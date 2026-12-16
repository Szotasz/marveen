// DESKTOPLEASE1206 phase 3b: the marveen-desktop proxy entry in a sub-agent's .mcp.json, like the marveen-browser
// entry: every sub-agent some desktop allows (disabled or not) gets it, every other one loses it, its other servers
// stay, a second run changes nothing, an agent without a folder (the main agent) is skipped. The entry runs the
// install's own proxy script with node and names the agent; it carries no token, no key and no endpoint.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const h = vi.hoisted(() => ({ agentsDir: '', agents: [] as string[], desktops: [] as Array<{ id: string; allowed_agents: string; disabled: number }> }))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  get AGENTS_BASE_DIR() { return h.agentsDir },
  listAgentNames: () => [...h.agents],
}))
vi.mock('../web/desktops.js', async (orig) => ({
  ...(await orig<typeof import('../web/desktops.js')>()),
  listDesktops: () => h.desktops.map((d) => ({ label: '', created_at: 0, updated_at: 0, ...d })),
}))

const dm = await import('../web/desktop-mcp.js')
const { WEBSEARCH_ENVELOPE_MATCHER, matcherCoversTool } = await import('../web/agent-scaffold.js')

const desk = (id: string, agents: string[], disabled = 0) => ({ id, allowed_agents: JSON.stringify(agents), disabled })
const mcp = (a: string) => JSON.parse(readFileSync(join(h.agentsDir, a, '.mcp.json'), 'utf-8')) as { mcpServers: Record<string, any> }

const ENV_CMD = 'python3 -I -S /x/browser-content-notice.py'
const writeSettings = (a: string, groups: unknown[]) => {
  mkdirSync(join(h.agentsDir, a, '.claude'), { recursive: true })
  writeFileSync(join(h.agentsDir, a, '.claude', 'settings.json'), JSON.stringify({ hooks: { PostToolUse: groups } }))
}
const envGroup = (matcher?: unknown) => ({ ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: 'command', command: ENV_CMD }] })
const cover = (...agents: string[]) => { for (const a of agents) writeSettings(a, [envGroup(WEBSEARCH_ENVELOPE_MATCHER)]) }
const mcpHas = (a: string) => existsSync(join(h.agentsDir, a, '.mcp.json')) && dm.DESKTOP_MCP_NAME in (mcp(a).mcpServers ?? {})
const names = () => dm.desktopToolNames()

beforeEach(() => {
  h.agentsDir = mkdtempSync(join(tmpdir(), 'dm-agents-'))
  h.agents = ['geri', 'dani']
  h.desktops = []
  for (const a of h.agents) mkdirSync(join(h.agentsDir, a), { recursive: true })
})

describe('the marveen-desktop MCP entry', () => {
  it('the entry runs the install\'s proxy script with node and names the agent, nothing else', () => {
    expect(dm.DESKTOP_MCP_NAME).toBe('marveen-desktop')
    expect(dm.desktopProxyPath()).toMatch(/[/\\]scripts[/\\]desktop-mcp[/\\]desktop-proxy\.mjs$/)
    expect(existsSync(dm.desktopProxyPath())).toBe(true)
    expect(dm.desktopMcpEntry('geri')).toEqual({ command: 'node', args: [dm.desktopProxyPath()], env: { MARVEEN_AGENT_NAME: 'geri' } })
  })

  it('an agent some desktop allows gets it, a disabled desktop counts too; its other servers stay; a second run changes nothing', () => {
    writeFileSync(join(h.agentsDir, 'geri', '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }))
    cover('geri', 'dani')
    h.desktops = [desk('desk-1', ['geri']), desk('desk-2', ['dani'], 1)]
    expect(dm.syncAgentDesktopMcp().sort()).toEqual(['dani', 'geri'])
    expect(mcp('geri').mcpServers[dm.DESKTOP_MCP_NAME]).toEqual(dm.desktopMcpEntry('geri'))
    expect(mcp('geri').mcpServers.other).toEqual({ command: 'x' })
    expect(mcp('dani').mcpServers[dm.DESKTOP_MCP_NAME]).toEqual(dm.desktopMcpEntry('dani'))
    expect(dm.syncAgentDesktopMcp()).toEqual([])
  })

  it('an agent no desktop allows any more loses it; its other servers stay; an agent never allowed gets no file', () => {
    cover('geri')
    h.desktops = [desk('desk-1', ['geri'])]
    dm.syncAgentDesktopMcp()
    const cfg = mcp('geri'); cfg.mcpServers.other = { command: 'y' }
    writeFileSync(join(h.agentsDir, 'geri', '.mcp.json'), JSON.stringify(cfg))
    h.desktops = [desk('desk-1', [])]
    expect(dm.syncAgentDesktopMcp()).toEqual(['geri'])
    expect(mcp('geri').mcpServers).toEqual({ other: { command: 'y' } })
    expect(existsSync(join(h.agentsDir, 'dani', '.mcp.json'))).toBe(false)
    h.desktops = []
    expect(dm.syncAgentDesktopMcp()).toEqual([])
  })

  it('an allowed name without an agent folder (the main agent) is skipped; a stale entry with other content is rewritten', () => {
    h.agents = ['geri', 'dani', 'main-one']
    cover('geri')
    h.desktops = [desk('desk-1', ['main-one', 'geri'])]
    expect(dm.syncAgentDesktopMcp()).toEqual(['geri'])
    expect(existsSync(join(h.agentsDir, 'main-one'))).toBe(false)
    const cfg = mcp('geri'); cfg.mcpServers[dm.DESKTOP_MCP_NAME] = { command: 'node', args: ['/elsewhere/proxy.mjs'] }
    writeFileSync(join(h.agentsDir, 'geri', '.mcp.json'), JSON.stringify(cfg))
    expect(dm.syncAgentDesktopMcp()).toEqual(['geri'])
    expect(mcp('geri').mcpServers[dm.DESKTOP_MCP_NAME]).toEqual(dm.desktopMcpEntry('geri'))
  })
})

describe('desktop envelope gate', () => {
  const run = (groups: unknown[] | null) => {
    if (groups) writeSettings('geri', groups)
    h.desktops = [desk('d', ['geri'])]
    dm.syncAgentDesktopMcp()
    return mcpHas('geri')
  }

  it('E1 managed matcher: written', () => { expect(run([envGroup(WEBSEARCH_ENVELOPE_MATCHER)])).toBe(true) })

  it('E2 operator matcher: withheld, earlier entry removed, warned', () => {
    cover('geri')
    writeFileSync(join(h.agentsDir, 'geri', '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }))
    h.desktops = [desk('d', ['geri'])]
    expect(dm.syncAgentDesktopMcp()).toEqual(['geri'])
    expect(mcpHas('geri')).toBe(true)
    writeSettings('geri', [envGroup('WebSearch|WebFetch|^Read$')])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(dm.syncAgentDesktopMcp()).toEqual(['geri'])
    expect(mcpHas('geri')).toBe(false)
    expect(mcp('geri').mcpServers.other).toEqual({ command: 'x' })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('geri')
    warn.mockRestore()
  })

  it('E3 *, empty and missing matcher: written', () => {
    for (const m of ['*', '', undefined]) {
      h.agents = ['geri']; mkdirSync(join(h.agentsDir, 'geri'), { recursive: true })
      expect(run([envGroup(m)])).toBe(true)
      writeFileSync(join(h.agentsDir, 'geri', '.mcp.json'), '{}')
    }
  })

  it('E4 plain name list', () => {
    expect(run([envGroup(names().join('|'))])).toBe(true)
    writeFileSync(join(h.agentsDir, 'geri', '.mcp.json'), '{}')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(run([envGroup(names().filter((n) => n !== 'mcp__marveen-desktop__desktop_list').join('|'))])).toBe(false)
    vi.restoreAllMocks()
  })

  it('E5 regex covering four of five: withheld', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(run([envGroup('mcp__marveen-desktop__desktop_(call|tools|lease|release)')])).toBe(false)
    vi.restoreAllMocks()
  })

  it('E6 invalid regex and non-string matchers: withheld', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const m of ['(', null, 5]) expect(run([envGroup(m)])).toBe(false)
    vi.restoreAllMocks()
  })

  it('E7 missing or invalid settings.json: withheld', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(run(null)).toBe(false)
    mkdirSync(join(h.agentsDir, 'geri', '.claude'), { recursive: true })
    writeFileSync(join(h.agentsDir, 'geri', '.claude', 'settings.json'), '{not json')
    expect(run(null)).toBe(false)
    vi.restoreAllMocks()
  })

  it('E8 matcher and envelope command must be in the same group', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const other = (m: string) => ({ matcher: m, hooks: [{ type: 'command', command: 'echo hi' }] })
    expect(run([other('*')])).toBe(false)
    expect(run([envGroup('WebSearch'), other('*')])).toBe(false)
    expect(run([{ matcher: '*', hooks: [{ type: 'command', command: 'python3 /x/other-notice.py' }] }])).toBe(false)
    vi.restoreAllMocks()
  })

  it('E9 matcherCoversTool', () => {
    for (const m of [undefined, '', '*']) expect(matcherCoversTool(m, 'X')).toBe(true)
    expect(matcherCoversTool('WebSearch|WebFetch', 'WebSearch')).toBe(true)
    expect(matcherCoversTool('WebSearch|WebFetch', 'WebSearchX')).toBe(false)
    expect(matcherCoversTool('WebSearchX|WebFetch', 'WebSearch')).toBe(false)
    expect(matcherCoversTool('^Read$|Foo.*', 'Read')).toBe(true)
    expect(matcherCoversTool('^Read$|Foo.*', 'ReadFile')).toBe(false)
    expect(matcherCoversTool('Read.*', 'mcp__x__ReadFile')).toBe(true)
    for (const m of ['(', null, 5]) expect(matcherCoversTool(m, 'X')).toBe(false)
  })

  it('E10 DESKTOP_PROXY_TOOLS matches the proxy script', () => {
    const src = readFileSync(dm.desktopProxyPath(), 'utf-8')
    const declared = [...src.matchAll(/name: '(desktop_[a-z_]+)'/g)].map((m) => m[1])
    expect(new Set(dm.DESKTOP_PROXY_TOOLS)).toEqual(new Set(declared))
  })
})
