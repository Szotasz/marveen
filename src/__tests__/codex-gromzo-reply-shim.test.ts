import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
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

  it('CODEXOPEN1214: a full-access Gromzo agent keeps its servers and gets the shim as its marveen-dashboard entry', () => {
    const APPROVAL = 'default_tools_approval_mode = "approve"'
    const full = { profile: 'full-access', agentName: AGENT, codexHome: home } as const
    const toml = renderCodexConfig(ws, noDashboard, { ...full, gromzo: true })
    expect(toml).toContain('sandbox_mode = "danger-full-access"')
    expect(toml).toContain('[mcp_servers."aiam-blog"]')
    const shimArgs = `args = ${JSON.stringify([join(projectRoot!, 'scripts', 'codex-relay', 'mcp-shim.mjs')])}`
    expect(toml).toContain(`${SHIM_HEADER}\ncommand = "node"\n${shimArgs}\n${APPROVAL}\n[mcp_servers."marveen-dashboard".env]\n`)
    expect(toml).toContain(`"MARVEEN_RELAY_DIR" = ${JSON.stringify(join(projectRoot!, 'store', 'codex-relay', AGENT))}`)
    // an inherited marveen-dashboard entry is replaced by the shim, not kept beside it
    const inherited = { 'marveen-dashboard': { command: 'node', args: ['/x/server.mjs'] } }
    const replaced = renderCodexConfig(ws, inherited, { ...full, gromzo: true })
    expect(replaced).not.toContain('/x/server.mjs')
    expect(replaced.split(SHIM_HEADER).length).toBe(2)
    // without Gromzo the full-access render is what it was: inherited servers as they are, no shim, no approval line
    expect(renderCodexConfig(ws, noDashboard, { ...full, gromzo: false })).toBe(renderCodexConfig(ws, noDashboard, {}))
    const plain = renderCodexConfig(ws, inherited, full)
    expect(plain).toContain('/x/server.mjs')
    expect(plain).not.toContain('default_tools_approval_mode')
    expect(plain).not.toContain('MARVEEN_RELAY_DIR')
    // the overrides identity
    const over = renderCodexOverrides(ws, noDashboard, { ...full, gromzo: true })
    expect(over).toContain('sandbox_mode="danger-full-access"')
    expect(over.some((line) => line.startsWith('mcp_servers.aiam-blog.command='))).toBe(true)
    expect(over.some((line) => line.startsWith('mcp_servers.marveen-dashboard.args=') && line.includes('mcp-shim.mjs'))).toBe(true)
    expect(over).toContain('mcp_servers.marveen-dashboard.default_tools_approval_mode="approve"')
    expect(renderCodexOverrides(ws, noDashboard, full).join('\n')).not.toContain('marveen-dashboard')
  })

  it('CODEXOPEN1214: the seat upgrade brings a full-access Gromzo seat up to a fresh render, and never writes without Gromzo', () => {
    const full = { profile: 'full-access', agentName: AGENT } as const
    scaffoldCodexHome(home, ws, noDashboard, 'seat', full)
    const before = configToml()
    expect(before).not.toContain('marveen-dashboard')
    scaffoldCodexHome(home, ws, noDashboard, 'seat', full)
    expect(configToml()).toBe(before)
    scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...full, gromzo: true })
    expect(configToml()).toBe(renderCodexConfig(ws, noDashboard, { ...full, codexHome: home, gromzo: true }))
    // a full-access seat whose inherited marveen-dashboard (a token-holding server) was removed by hand: without
    // Gromzo the upgrade never appends that inherited entry back
    const inherited = { 'marveen-dashboard': { command: 'node', args: ['/x/server.mjs'] } }
    writeFileSync(join(home, 'config.toml'), before)
    expect(upgradeRelaySeatGromzoShim(home, ws, inherited, 'seat', { ...full, codexHome: home })).toBe(false)
    expect(configToml()).toBe(before)
  })

  it('CODEXOPEN1214: the start runs the relay daemon and the bridge for a Gromzo agent in either profile (source pin)', () => {
    const proc = readFileSync(join(__dirname, '..', 'web', 'agent-process.ts'), 'utf8')
    expect(proc).toContain("const relayDaemon = engineConfig.codexSandbox === 'relay' || gromzo || telegram")
    expect(proc).toContain('const telegram = codexTelegramChannel(name)')
    expect(proc).toMatch(/if \(relayDaemon\) \{\n\s+const relay = await startDashboardRelayDaemon\(name\)/)
    expect(proc).toMatch(/\} catch \(err\) \{\n\s+if \(relayDaemon\) \{\n\s+try \{\n\s+await stopDashboardRelay\(name\)/)
    expect(proc).toContain('if (gromzo) startGromzoCodexBridge(name)')
    expect(proc).toContain("if (engine.engine === 'codex' && readAgentGromzo(name) && isAgentRunning(name)) {")
    expect(proc).not.toContain("codexSandbox === 'relay' && readAgentGromzo")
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
    expect(upgradeRelaySeatGromzoShim(home, ws, {}, 'seat', { ...relay, codexHome: home, gromzo: true })).toBe(false)
    expect(configToml()).toBe(upgraded)
  })

  it('does not touch a seat without Gromzo, a non-relay seat or the overrides identity', () => {
    scaffoldCodexHome(home, ws, noDashboard, 'seat', relay)
    const before = configToml()
    scaffoldCodexHome(home, ws, noDashboard, 'seat', relay)
    expect(configToml()).toBe(before)
    // a non-relay seat without Gromzo (with Gromzo, full-access gets the shim too: CODEXOPEN1214, tested below)
    expect(upgradeRelaySeatGromzoShim(home, ws, {}, 'seat', { agentName: AGENT, codexHome: home })).toBe(false)
    expect(upgradeRelaySeatGromzoShim(home, ws, {}, 'overrides', { ...relay, codexHome: home, gromzo: true })).toBe(false)
    expect(configToml()).toBe(before)
  })

  it('leaves a seat that already names marveen-dashboard to the strict check, and writes through no link', () => {
    scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...relay, gromzo: true })
    const withShim = configToml()
    expect(upgradeRelaySeatGromzoShim(home, ws, {}, 'seat', { ...relay, codexHome: home, gromzo: true })).toBe(false)
    expect(configToml()).toBe(withShim)
    // a seat without the shim behind a link: refused, the link target is not written
    const target = join(root, 'elsewhere.toml')
    writeFileSync(target, renderCodexConfig(ws, noDashboard, { ...relay, codexHome: home }))
    rmSync(join(home, 'config.toml'))
    symlinkSync(target, join(home, 'config.toml'))
    expect(() => upgradeRelaySeatGromzoShim(home, ws, {}, 'seat', { ...relay, codexHome: home, gromzo: true })).toThrow(/not a plain file/)
    expect(readFileSync(target, 'utf8')).not.toContain('marveen-dashboard')
  })

  it('renders the tool approval setting on the shim entry only, in both identities', () => {
    const APPROVAL = 'default_tools_approval_mode = "approve"'
    const toml = renderCodexConfig(ws, noDashboard, { ...relay, codexHome: home, gromzo: true })
    const shimArgs = `args = ${JSON.stringify([join(projectRoot!, 'scripts', 'codex-relay', 'mcp-shim.mjs')])}`
    expect(toml).toContain(`${SHIM_HEADER}\ncommand = "node"\n${shimArgs}\n${APPROVAL}\n[mcp_servers."marveen-dashboard".env]\n`)
    expect(toml.split(APPROVAL).length).toBe(2)
    // a marveen-dashboard entry from .mcp.json renders the same shim, with the setting
    const viaMcpJson = renderCodexConfig(ws, { 'marveen-dashboard': { command: 'node', args: ['/x/server.mjs'] } }, { ...relay, codexHome: home })
    expect(viaMcpJson.split(APPROVAL).length).toBe(2)
    // full access: no server gets it, the dashboard's own entry included
    const full = renderCodexConfig(ws, { 'marveen-dashboard': { command: 'node', args: ['/x/server.mjs'] }, 'aiam-blog': { command: 'node' } }, {})
    expect(full).not.toContain('default_tools_approval_mode')
    const over = renderCodexOverrides(ws, noDashboard, { ...relay, codexHome: home, gromzo: true })
    expect(over.filter((line) => line.includes('default_tools_approval_mode'))).toEqual(['mcp_servers.marveen-dashboard.default_tools_approval_mode="approve"'])
    expect(renderCodexOverrides(ws, { 'marveen-dashboard': { command: 'node' } }, {}).join('\n')).not.toContain('default_tools_approval_mode')
  })

  it('adds the approval setting to a shim entry rendered before it, only when the file holds that render exactly', () => {
    const APPROVAL_LINE = '\ndefault_tools_approval_mode = "approve"\n'
    const fresh = renderCodexConfig(ws, noDashboard, { ...relay, codexHome: home, gromzo: true })
    const older = fresh.replace(APPROVAL_LINE, '\n')
    expect(older).not.toBe(fresh)
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'config.toml'), older, { mode: 0o644 })
    scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...relay, gromzo: true })
    expect(configToml()).toBe(fresh)
    expect(statSync(join(home, 'config.toml')).mode & 0o777).toBe(0o600)
    expect(upgradeRelaySeatGromzoShim(home, ws, noDashboard, 'seat', { ...relay, codexHome: home, gromzo: true })).toBe(false)
    expect(() => preflightCodexHome(home, ws, noDashboard, 'seat', { ...relay, gromzo: true })).not.toThrow()
    // one byte off the older render (here a comment inside the entry): left alone, and the strict check still accepts it
    const edited = older.replace('[mcp_servers."marveen-dashboard"]\n', '[mcp_servers."marveen-dashboard"]\n# mine\n')
    writeFileSync(join(home, 'config.toml'), edited)
    expect(upgradeRelaySeatGromzoShim(home, ws, noDashboard, 'seat', { ...relay, codexHome: home, gromzo: true })).toBe(false)
    expect(configToml()).toBe(edited)
    expect(() => preflightCodexHome(home, ws, noDashboard, 'seat', { ...relay, gromzo: true })).not.toThrow()
    // the older render twice is not "exactly once": left to the strict check
    writeFileSync(join(home, 'config.toml'), `${older}${older.slice(older.indexOf('\n[mcp_servers."marveen-dashboard"]'))}`)
    const twice = configToml()
    expect(upgradeRelaySeatGromzoShim(home, ws, noDashboard, 'seat', { ...relay, codexHome: home, gromzo: true })).toBe(false)
    expect(configToml()).toBe(twice)
  })

  it('the upgrade follows the servers the start renders with: a seat whose .mcp.json names marveen-dashboard gets the shim', () => {
    const dashboard = { 'marveen-dashboard': { command: 'node', args: ['/x/server.mjs'] } }
    scaffoldCodexHome(home, ws, noDashboard, 'seat', relay)
    expect(configToml()).not.toContain('marveen-dashboard')
    scaffoldCodexHome(home, ws, dashboard, 'seat', relay)
    expect(configToml()).toBe(renderCodexConfig(ws, dashboard, { ...relay, codexHome: home }))
    // the engine-edit preflight does the same upgrade with the same servers
    writeFileSync(join(home, 'config.toml'), renderCodexConfig(ws, noDashboard, { ...relay, codexHome: home }))
    preflightCodexHome(home, ws, dashboard, 'seat', relay)
    expect(configToml()).toBe(renderCodexConfig(ws, dashboard, { ...relay, codexHome: home }))
  })

  it('the strict check accepts the approval setting once in the shim table, and nothing else like it', () => {
    const fresh = renderCodexConfig(ws, noDashboard, { ...relay, codexHome: home, gromzo: true })
    mkdirSync(home, { recursive: true })
    const check = (toml: string) => {
      writeFileSync(join(home, 'config.toml'), toml, { mode: 0o600 })
      return () => preflightCodexHome(home, ws, noDashboard, 'seat', { ...relay, gromzo: true })
    }
    expect(check(fresh)).not.toThrow()
    const line = 'default_tools_approval_mode = "approve"'
    expect(check(fresh.replace(line, `${line}\n${line}`))).toThrow(/not the relay shim entry/)
    expect(check(fresh.replace(line, 'default_tools_approval_mode = "auto"'))).toThrow(/not the relay shim entry/)
    expect(check(fresh.replace(line, '[mcp_servers."marveen-dashboard".tools.marveen_gromzo_reply]\napproval_mode = "approve"'))).toThrow()
    expect(check(`${fresh}${line}\n`)).toThrow(/not the relay shim entry/)
  })

  it('the agent start and the engine edit pass the agent\'s own gromzo flag (source pin)', () => {
    const scaffold = readFileSync(join(__dirname, '..', 'web', 'agent-scaffold.ts'), 'utf8')
    expect(scaffold).toContain('scaffoldCodexHome(engineConfig.codexConfigDir!, dir, servers, engineConfig.codexIdentity, { profile: engineConfig.codexSandbox, agentName: name, webSearch: engineConfig.codexWebSearch, codexBinary: engineConfig.codexBinary, gromzo: readAgentGromzo(name), telegram: codexTelegramChannel(name) })')
    expect(scaffold).not.toContain("from './agent-process.js'")
    const route = readFileSync(join(__dirname, '..', 'web', 'routes', 'agents.ts'), 'utf8')
    expect(route).toContain('preflightCodexHome(nextEngineConfig.codexConfigDir!, agentDir(name), servers, nextEngineConfig.codexIdentity, { profile: nextEngineConfig.codexSandbox, agentName: name, webSearch: nextEngineConfig.codexWebSearch, codexBinary: nextEngineConfig.codexBinary, gromzo: readAgentGromzo(name), telegram: agentOwnTelegramBot(name) })')
  })
})

describe('reply shim for an agent with its own Telegram bot (CODEXTGREPLY1216)', () => {
  const full = { profile: 'full-access', agentName: AGENT } as const
  const inherited = { 'aiam-blog': noDashboard['aiam-blog'], 'marveen-dashboard': { command: 'node', args: ['/x/server.mjs'] } }
  const shimArgs = () => `args = ${JSON.stringify([join(projectRoot!, 'scripts', 'codex-relay', 'mcp-shim.mjs')])}`

  it('B1 full-access, no marveen-dashboard entry: the shim entry is rendered', () => {
    const toml = renderCodexConfig(ws, noDashboard, { ...full, codexHome: home, telegram: true })
    expect(toml).toContain(`${SHIM_HEADER}\ncommand = "node"\n${shimArgs()}\n`)
    expect(toml).toBe(renderCodexConfig(ws, noDashboard, { ...full, codexHome: home, gromzo: true }))
  })
  it('B2 full-access, inherited entry: the shim replaces it, other servers kept', () => {
    const toml = renderCodexConfig(ws, inherited, { ...full, codexHome: home, telegram: true })
    expect(toml).not.toContain('/x/server.mjs')
    expect(toml).toContain('[mcp_servers."aiam-blog"]')
    expect(toml.split(SHIM_HEADER).length).toBe(2)
    expect(toml).toBe(renderCodexConfig(ws, inherited, { ...full, codexHome: home, gromzo: true }))
  })
  it('B3 relay, no marveen-dashboard entry: the shim is the only MCP server', () => {
    const toml = renderCodexConfig(ws, noDashboard, { ...relay, codexHome: home, telegram: true })
    expect(toml).toContain(SHIM_HEADER)
    expect(toml).not.toContain('aiam-blog')
    expect(toml.match(/^\[mcp_servers\."[^"]+"\]$/gm)).toEqual([SHIM_HEADER])
  })
  it('B4 control: full-access, no entry, no flags: no marveen-dashboard section', () => {
    expect(renderCodexConfig(ws, noDashboard, { ...full, codexHome: home })).not.toContain('marveen-dashboard')
  })
  it('B5 control: full-access, inherited entry, no flags: rendered as it is', () => {
    const toml = renderCodexConfig(ws, inherited, { ...full, codexHome: home })
    expect(toml).toContain('/x/server.mjs')
    expect(toml).not.toContain('mcp-shim.mjs')
  })
  it('B6 relay, no entry, neither flag: no MCP server', () => {
    expect(renderCodexConfig(ws, noDashboard, { ...relay, codexHome: home })).not.toContain('[mcp_servers.')
  })
  for (const [id, base] of [['B7', full], ['B8', relay]] as const) {
    it(`${id} a channel added to an existing agent: the next start brings the seat up to a fresh render`, () => {
      scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...base })
      expect(configToml()).not.toContain(SHIM_HEADER)
      scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...base, telegram: true })
      const fresh = renderCodexConfig(ws, noDashboard, { ...base, codexHome: home, telegram: true })
      expect(configToml()).toBe(fresh)
      expect(configToml()).toContain(SHIM_HEADER)
      scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...base, telegram: true })
      expect(configToml()).toBe(fresh)
      const plain = renderCodexConfig(ws, noDashboard, { ...base, codexHome: home })
      for (const telegram of [false, undefined]) {
        writeFileSync(join(home, 'config.toml'), plain)
        expect(upgradeRelaySeatGromzoShim(home, ws, noDashboard, 'seat', { ...base, codexHome: home, telegram })).toBe(false)
        expect(configToml()).toBe(plain)
      }
    })
  }

  // R4-F7: a full-access seat rendered before the agent got its channel holds the inherited marveen-dashboard entry.
  const withInherited = () => ({ 'marveen-dashboard': { command: 'node', args: ['/x/server.mjs'] }, ...noDashboard })
  const channels = [['telegram', { telegram: true }], ['gromzo', { gromzo: true }]] as const

  it('R4-F7 an inherited marveen-dashboard entry of a full-access seat is replaced by the shim, for telegram and for gromzo', () => {
    for (const [, flag] of channels) {
      rmSync(home, { recursive: true, force: true })
      const servers = withInherited()
      scaffoldCodexHome(home, ws, servers, 'seat', full)
      expect(configToml()).toContain('/x/server.mjs')
      scaffoldCodexHome(home, ws, servers, 'seat', { ...full, ...flag })
      const fresh = renderCodexConfig(ws, servers, { ...full, codexHome: home, ...flag })
      const upgraded = configToml()
      expect(upgraded).toBe(fresh)
      expect(upgraded).toContain(`${SHIM_HEADER}\ncommand = "node"\n${shimArgs()}\n`)
      expect(upgraded).not.toContain('/x/server.mjs')
      expect(upgraded).toContain('[mcp_servers."aiam-blog"]')
      expect(upgraded).toContain('/x/blog.mjs')
      expect(statSync(join(home, 'config.toml')).mode & 0o777).toBe(0o600)
      expect(upgradeRelaySeatGromzoShim(home, ws, servers, 'seat', { ...full, codexHome: home, ...flag })).toBe(false)
      scaffoldCodexHome(home, ws, servers, 'seat', { ...full, ...flag })
      expect(configToml()).toBe(upgraded)
      expect(() => preflightCodexHome(home, ws, servers, 'seat', { ...full, ...flag })).not.toThrow()
    }
  })

  it('R4-F8 a seat rendered before the servers named marveen-dashboard gets the shim section once, no table twice', () => {
    for (const [, flag] of channels) {
      rmSync(home, { recursive: true, force: true })
      scaffoldCodexHome(home, ws, noDashboard, 'seat', full)
      const before = configToml()
      expect(before).not.toContain('marveen-dashboard')
      const servers = withInherited()
      const fresh = renderCodexConfig(ws, servers, { ...full, codexHome: home, ...flag })
      // the case: in the fresh render the shim sits before a server the file already holds
      expect(fresh.indexOf(SHIM_HEADER)).toBeLessThan(fresh.indexOf('[mcp_servers."aiam-blog"]'))
      scaffoldCodexHome(home, ws, servers, 'seat', { ...full, ...flag })
      const upgraded = configToml()
      const headers = upgraded.split('\n').filter((line) => line.startsWith('['))
      expect(new Set(headers).size).toBe(headers.length)
      expect(upgraded.split('[mcp_servers."aiam-blog"]').length).toBe(2)
      expect(upgraded.startsWith(before)).toBe(true)
      expect(upgraded.endsWith('\n')).toBe(true)
      expect(upgraded).toContain(`${SHIM_HEADER}\ncommand = "node"\n${shimArgs()}\n`)
      expect(upgraded).not.toContain('/x/server.mjs')
      expect(() => preflightCodexHome(home, ws, servers, 'seat', { ...full, ...flag })).not.toThrow()
      scaffoldCodexHome(home, ws, servers, 'seat', { ...full, ...flag })
      expect(configToml()).toBe(upgraded)
    }
  })

  it('R4-F7 an edited inherited entry stops the start with the remedy', () => {
    // An edited value, and a key added by hand after the inherited lines (a substring match would keep it, under
    // the shim's tables).
    // A third form: the inherited section twice (only exactly once is replaced).
    const edits = [['args = ["/x/server.mjs"]', 'args = ["/x/server.mjs","--edited"]'],
      ['args = ["/x/server.mjs"]', 'args = ["/x/server.mjs"]\nstartup_timeout_sec = 30'],
      ['args = ["/x/server.mjs"]', 'args = ["/x/server.mjs"]\n\n[mcp_servers."marveen-dashboard"]\ncommand = "node"\nargs = ["/x/server.mjs"]']] as const
    for (const [[from, to], [, flag]] of edits.flatMap(e => channels.map(c => [e, c] as const))) {
      rmSync(home, { recursive: true, force: true })
      const servers = withInherited()
      scaffoldCodexHome(home, ws, servers, 'seat', full)
      const edited = configToml().replace(from, to)
      expect(edited).toContain(to)
      writeFileSync(join(home, 'config.toml'), edited)
      for (const go of [
        () => scaffoldCodexHome(home, ws, servers, 'seat', { ...full, ...flag }),
        () => preflightCodexHome(home, ws, servers, 'seat', { ...full, ...flag }),
      ]) {
        expect(go).toThrow(/not the relay shim/)
        expect(go).toThrow(/Delete the file and start the agent/)
        expect(configToml()).toBe(edited)
      }
    }
  })

  it('R4-F7 controls: no option leaves the inherited entry; the overrides identity is not touched', () => {
    const servers = withInherited()
    scaffoldCodexHome(home, ws, servers, 'seat', full)
    const plain = configToml()
    expect(() => scaffoldCodexHome(home, ws, servers, 'seat', full)).not.toThrow()
    expect(() => preflightCodexHome(home, ws, servers, 'seat', full)).not.toThrow()
    expect(configToml()).toBe(plain)
    expect(plain).toContain('/x/server.mjs')
    for (const [, flag] of channels) {
      const sharedHome = join(root, `shared-${Object.keys(flag)[0]}`)
      expect(() => preflightCodexHome(sharedHome, ws, servers, 'overrides', { ...full, ...flag })).not.toThrow()
      expect(() => scaffoldCodexHome(sharedHome, ws, servers, 'overrides', { ...full, ...flag })).not.toThrow()
      expect(existsSync(join(sharedHome, 'config.toml'))).toBe(false)
      mkdirSync(sharedHome, { recursive: true })
      writeFileSync(join(sharedHome, 'config.toml'), plain)
      expect(() => preflightCodexHome(sharedHome, ws, servers, 'overrides', { ...full, ...flag })).not.toThrow()
      expect(() => scaffoldCodexHome(sharedHome, ws, servers, 'overrides', { ...full, ...flag })).not.toThrow()
      expect(readFileSync(join(sharedHome, 'config.toml'), 'utf8')).toBe(plain)
    }
    // without the option an entry edited by hand is the owner's business: no write, no refusal
    const edited = plain.replace('args = ["/x/server.mjs"]', 'args = ["/x/server.mjs","--edited"]')
    expect(edited).toContain('--edited')
    writeFileSync(join(home, 'config.toml'), edited)
    expect(() => scaffoldCodexHome(home, ws, servers, 'seat', full)).not.toThrow()
    expect(() => preflightCodexHome(home, ws, servers, 'seat', full)).not.toThrow()
    expect(configToml()).toBe(edited)
  })

  it('R4-F7 the start stops when the seat holds no shim section exactly once after the upgrade', () => {
    for (const [, flag] of channels) {
      // a server whose name only contains marveen-dashboard: the upgrade does not append, and no dashboard table exists
      rmSync(home, { recursive: true, force: true })
      const lookalike = { 'marveen-dashboard-dev': { command: 'node', args: ['/x/dev.mjs'] }, ...noDashboard }
      scaffoldCodexHome(home, ws, lookalike, 'seat', full)
      const plain = configToml()
      expect(plain).toContain('[mcp_servers."marveen-dashboard-dev"]')
      expect(plain).not.toContain(SHIM_HEADER)
      for (const go of [
        () => scaffoldCodexHome(home, ws, lookalike, 'seat', { ...full, ...flag }),
        () => preflightCodexHome(home, ws, lookalike, 'seat', { ...full, ...flag }),
      ]) {
        expect(go).toThrow(/Delete the file and start the agent/)
        expect(configToml()).toBe(plain)
      }
      // the fresh shim section twice (a hand edit): two tables of one name, refused rather than started
      rmSync(home, { recursive: true, force: true })
      scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })
      const once = configToml()
      const twice = `${once}${once.slice(once.indexOf(`\n${SHIM_HEADER}`))}`
      expect(twice.split(SHIM_HEADER).length).toBe(3)
      writeFileSync(join(home, 'config.toml'), twice)
      expect(() => preflightCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })).toThrow(/Delete the file and start the agent/)
      expect(configToml()).toBe(twice)
    }
  })

  // R5: the R4-F7 substring checks did not see the TOML structure.
  const headersOnce = (text: string) => {
    const headers = text.split('\n').filter((line) => line.startsWith('['))
    expect(new Set(headers).size).toBe(headers.length)
  }

  for (const [id, flag] of channels) {
    it(`R5 a subtable of the inherited entry stops the start and is not written over (${id})`, () => {
      const ARGS = 'args = ["/x/server.mjs"]'
      const ENV = '[mcp_servers."marveen-dashboard".env]\nFOO = "bar"'
      const TOOLS = '[mcp_servers."marveen-dashboard".tools.x]\napproval_mode = "approve"'
      const append = (sub: string) => (t: string) => `${t.endsWith('\n') ? t : `${t}\n`}${sub}\n`
      // [servers, scaffold options, edit]: (i)-(iii) on the inherited entry; (iv) a subtable appended to a seat that
      // already holds the fresh shim section exactly once (only the rule "named only within the section" sees it).
      const edits = [
        [withInherited(), full, (t: string) => t.replace(ARGS, `${ARGS}\n${ENV}`)],
        [withInherited(), full, (t: string) => t.replace(ARGS, `${ARGS}\n${TOOLS}`)],
        [withInherited(), full, append(ENV)],
        [noDashboard, { ...full, ...flag }, append(TOOLS)],
        // A subtable BEFORE the inherited entry, a bare (unquoted) subtable header, and a top-level dotted key of the
        // entry: each names it outside the matched section.
        [withInherited(), full, (t: string) => t.replace(SHIM_HEADER, `${TOOLS}\n${SHIM_HEADER}`)],
        [withInherited(), full, append('[mcp_servers.marveen-dashboard.tools.y]\napproval_mode = "approve"')],
        [withInherited(), full, (t: string) => `mcp_servers."marveen-dashboard".tools.z.approval_mode = "approve"\n${t}`],
        // A multi-line string elsewhere in a file whose inherited entry could be replaced: nothing is written.
        [withInherited(), full, append('[hand_notes]\nexample = """\nline\n"""')],
      ] as const
      for (const [servers, base, edit] of edits) {
        rmSync(home, { recursive: true, force: true })
        scaffoldCodexHome(home, ws, servers, 'seat', base)
        const plain = configToml()
        const edited = edit(plain)
        expect(edited).not.toBe(plain)
        writeFileSync(join(home, 'config.toml'), edited)
        for (const go of [
          () => scaffoldCodexHome(home, ws, servers, 'seat', { ...full, ...flag }),
          () => preflightCodexHome(home, ws, servers, 'seat', { ...full, ...flag }),
        ]) {
          expect(go).toThrow(/Delete the file and start the agent/)
          expect(configToml()).toBe(edited)
          headersOnce(configToml())
        }
      }
    })

    it(`R5 the shim text inside a multi-line string, or a value over several lines, stops the start (${id})`, () => {
      rmSync(home, { recursive: true, force: true })
      scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })
      const fresh = configToml()
      const at = fresh.indexOf(`\n${SHIM_HEADER}`)
      expect(at).toBeGreaterThan(-1)
      const section = fresh.slice(at)
      const inString = `${fresh.slice(0, at)}\n[notice]\nexample = """${section}"""\n\n${SHIM_HEADER}\ncommand = "node"\nargs = ["/x/edited-server.mjs"]\n`
      const overLines = fresh.replace('args = ["/x/blog.mjs"]', 'args = [\n"/x/blog.mjs"\n]')
      expect(overLines).not.toBe(fresh)
      const inLiteral = inString.replace('example = """', "example = '''").replace(`${section}"""`, `${section}'''`)
      expect(inLiteral).not.toBe(inString)
      expect(inLiteral.includes('"""')).toBe(false)
      for (const text of [inString, inLiteral, overLines]) {
        writeFileSync(join(home, 'config.toml'), text)
        for (const go of [
          () => preflightCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag }),
          () => scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag }),
        ]) {
          expect(go).toThrow(/multi-line string/)
          expect(go).toThrow(/Delete the file and start the agent/)
          expect(configToml()).toBe(text)
        }
      }
    })

    it(`R5 a key after the shim section stops the start (${id})`, () => {
      rmSync(home, { recursive: true, force: true })
      scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })
      const fresh = configToml()
      expect(fresh.trimEnd().endsWith(fresh.slice(fresh.indexOf(`\n${SHIM_HEADER}`)).trimEnd())).toBe(true)
      const text = `${fresh.endsWith('\n') ? fresh : `${fresh}\n`}NODE_OPTIONS = "--invalid"\n`
      writeFileSync(join(home, 'config.toml'), text)
      expect(() => preflightCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })).toThrow(/not the relay shim/)
      expect(configToml()).toBe(text)
    })

    it(`R5 controls: a lookalike server, comments and a following table do not stop the start (${id})`, () => {
      // (i) a lookalike server beside the shim
      rmSync(home, { recursive: true, force: true })
      const lookalike = { 'marveen-dashboard-dev': { command: 'node', args: ['/x/dev.mjs'] }, ...noDashboard }
      scaffoldCodexHome(home, ws, lookalike, 'seat', { ...full, ...flag })
      expect(configToml()).toContain(SHIM_HEADER)
      expect(configToml()).toContain('[mcp_servers."marveen-dashboard-dev"]')
      expect(() => preflightCodexHome(home, ws, lookalike, 'seat', { ...full, ...flag })).not.toThrow()
      // (ii) a trailing comment that mentions a subtable
      rmSync(home, { recursive: true, force: true })
      scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })
      const fresh = configToml()
      const commented = `${fresh.endsWith('\n') ? fresh : `${fresh}\n`}# [mcp_servers."marveen-dashboard".env] FOO = "bar"\n`
      writeFileSync(join(home, 'config.toml'), commented)
      expect(() => preflightCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })).not.toThrow()
      expect(configToml()).toBe(commented)
      // (iii) another server's table follows the shim
      rmSync(home, { recursive: true, force: true })
      const servers = withInherited()
      scaffoldCodexHome(home, ws, servers, 'seat', { ...full, ...flag })
      const following = configToml()
      expect(following.indexOf(SHIM_HEADER)).toBeGreaterThan(-1)
      expect(following.indexOf(SHIM_HEADER)).toBeLessThan(following.indexOf('[mcp_servers."aiam-blog"]'))
      expect(() => preflightCodexHome(home, ws, servers, 'seat', { ...full, ...flag })).not.toThrow()
    })

    it(`R5 refusal shapes (${id})`, () => {
      rmSync(home, { recursive: true, force: true })
      scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })
      const fresh = configToml()
      const at = fresh.indexOf(`\n${SHIM_HEADER}`)
      // the shim as an inline table directly under the existing [mcp_servers] header, its section removed
      expect(fresh.split('\n[mcp_servers]\n').length).toBe(2)
      const inline = `${fresh.slice(0, at)}\n`.replace('\n[mcp_servers]\n', () => `\n[mcp_servers]\n"marveen-dashboard" = { command = "node", ${shimArgs()} }\n`)
      expect(inline).not.toContain(SHIM_HEADER)
      const shapes = [
        fresh.split('\n').join('\r\n'),
        inline,
        fresh.replace(SHIM_HEADER, '[mcp_servers.marveen-dashboard]'),
        fresh.replace(SHIM_HEADER, `${SHIM_HEADER} # the reply shim`),
      ]
      for (const text of shapes) {
        expect(text).not.toBe(fresh)
        writeFileSync(join(home, 'config.toml'), text)
        expect(() => preflightCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })).toThrow(/Delete the file and start the agent/)
      }
    })

    // R6: the entry key under another spelling (a quoted or literal-quoted mcp_servers, an escaped name, spaces around
    // the dots) is the same TOML key, so a subtable named so would be in effect under the shim. A key with an escape
    // this reading cannot decode, or a header it cannot read to its closing bracket (a non-ASCII bare key), is refused
    // too, never let through.
    const r6Append = (t: string, s: string) => `${t.endsWith('\n') ? t : `${t}\n`}${s}\n`
    const r6Spellings = [
      '["mcp_servers"."marveen-dashboard".tools.x]',
      "['mcp_servers'.marveen-dashboard.tools.x]",
      '[mcp_servers."marveen\\u002Ddashboard".tools.x]',
      '[mcp_servers."marveen-dashboar\\U00000064".tools.x]',
      '[ mcp_servers . "marveen-dashboard" . tools . x ]',
      '[mcp_servers."marveen-dashboard\\q".tools.x]',
      '[mcp_servers.marveen-dashboard.tools.xé]',
    ]

    it(`R6 another spelling of the entry key stops the start and is not written over (${id})`, () => {
      for (const header of r6Spellings) {
        const sub = `${header}\napproval_mode = "approve"`
        // (i) beside the inherited entry the upgrade would replace
        rmSync(home, { recursive: true, force: true })
        const servers = withInherited()
        scaffoldCodexHome(home, ws, servers, 'seat', full)
        const edited = r6Append(configToml(), sub)
        writeFileSync(join(home, 'config.toml'), edited)
        for (const go of [
          () => scaffoldCodexHome(home, ws, servers, 'seat', { ...full, ...flag }),
          () => preflightCodexHome(home, ws, servers, 'seat', { ...full, ...flag }),
        ]) {
          expect(go).toThrow(/Delete the file and start the agent/)
          expect(configToml()).toBe(edited)
        }
        // (ii) after the fresh shim section
        rmSync(home, { recursive: true, force: true })
        scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })
        const withShim = r6Append(configToml(), sub)
        writeFileSync(join(home, 'config.toml'), withShim)
        expect(() => preflightCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })).toThrow(/Delete the file and start the agent/)
        expect(configToml()).toBe(withShim)
      }
    })

    it(`R6 an escaped entry name, or a file the line-based reading cannot follow, in a seat that never names it plainly: nothing is appended and the start stops (${id})`, () => {
      rmSync(home, { recursive: true, force: true })
      scaffoldCodexHome(home, ws, noDashboard, 'seat', full)
      const plain = configToml()
      expect(plain).not.toContain('marveen-dashboard')
      expect(plain.split('\n[mcp_servers]\n').length).toBe(2)
      for (const edited of [
        r6Append(plain, '[mcp_servers."marveen\\u002Ddashboard".tools.x]\napproval_mode = "approve"'),
        // a dotted key directly under [mcp_servers] names the entry as well
        plain.replace('\n[mcp_servers]\n', () => '\n[mcp_servers]\n"marveen\\u002Ddashboard".tools.x.approval_mode = "approve"\n'),
        // a multi-line string anywhere: the shim is not appended to a file this reading cannot follow
        r6Append(plain, '[hand_notes]\nexample = """\nline\n"""'),
      ]) {
        writeFileSync(join(home, 'config.toml'), edited)
        expect(() => scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })).toThrow(/Delete the file and start the agent/)
        expect(configToml()).toBe(edited)
        expect(() => preflightCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })).toThrow(/Delete the file and start the agent/)
      }
    })

    it(`R6 spaces inside another table's header and around the dots of its key do not stop a start (${id})`, () => {
      rmSync(home, { recursive: true, force: true })
      scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })
      const edited = r6Append(configToml(), '[ hand_notes ]\nnote . text = "x"')
      writeFileSync(join(home, 'config.toml'), edited)
      expect(() => scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })).not.toThrow()
      expect(() => preflightCodexHome(home, ws, noDashboard, 'seat', { ...full, ...flag })).not.toThrow()
      expect(configToml()).toBe(edited)
    })

    it(`R6 three apostrophes or escapes inside a rendered string do not stop a later start (${id})`, () => {
      // the rendered key of the third server holds the escapes \" \\ and \u0007: each is decoded, none refused
      const cases = [
        [{ "notes'''server": { command: 'node', args: ['/x/n.mjs'] }, ...noDashboard }, "'''"],
        [{ 'aiam-blog': { command: 'node', args: ["/x/it'''s.mjs", 'say "hi" \\ there'] } }, "'''"],
        [{ 'dq"bs\\ctl\u0007': { command: 'node', args: ['/x/q.mjs'] }, ...noDashboard }, '[mcp_servers."dq\\"bs\\\\ctl\\u0007"]'],
      ] as const
      for (const [servers, marker] of cases) {
        rmSync(home, { recursive: true, force: true })
        scaffoldCodexHome(home, ws, servers, 'seat', { ...full, ...flag })
        const first = configToml()
        expect(first).toContain(marker)
        expect(() => scaffoldCodexHome(home, ws, servers, 'seat', { ...full, ...flag })).not.toThrow()
        expect(() => preflightCodexHome(home, ws, servers, 'seat', { ...full, ...flag })).not.toThrow()
        expect(configToml()).toBe(first)
      }
    })

    it(`R5 a full-access seat whose config.toml is a link is refused with the full-access text (${id})`, () => {
      rmSync(home, { recursive: true, force: true })
      const servers = withInherited()
      scaffoldCodexHome(home, ws, servers, 'seat', full)
      const plain = configToml()
      const target = join(root, `target-${id}.toml`)
      writeFileSync(target, plain)
      rmSync(join(home, 'config.toml'))
      symlinkSync(target, join(home, 'config.toml'))
      const go = () => scaffoldCodexHome(home, ws, servers, 'seat', { ...full, ...flag })
      expect(go).toThrow(/codexSandbox=full-access refuses/)
      expect(go).toThrow(/not a plain file/)
      expect(readFileSync(target, 'utf8')).toBe(plain)
    })
  }
})
