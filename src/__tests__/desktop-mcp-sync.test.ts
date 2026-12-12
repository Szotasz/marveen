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

const desk = (id: string, agents: string[], disabled = 0) => ({ id, allowed_agents: JSON.stringify(agents), disabled })
const mcp = (a: string) => JSON.parse(readFileSync(join(h.agentsDir, a, '.mcp.json'), 'utf-8')) as { mcpServers: Record<string, any> }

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
    h.desktops = [desk('desk-1', ['geri']), desk('desk-2', ['dani'], 1)]
    expect(dm.syncAgentDesktopMcp().sort()).toEqual(['dani', 'geri'])
    expect(mcp('geri').mcpServers[dm.DESKTOP_MCP_NAME]).toEqual(dm.desktopMcpEntry('geri'))
    expect(mcp('geri').mcpServers.other).toEqual({ command: 'x' })
    expect(mcp('dani').mcpServers[dm.DESKTOP_MCP_NAME]).toEqual(dm.desktopMcpEntry('dani'))
    expect(dm.syncAgentDesktopMcp()).toEqual([])
  })

  it('an agent no desktop allows any more loses it; its other servers stay; an agent never allowed gets no file', () => {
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
    h.desktops = [desk('desk-1', ['main-one', 'geri'])]
    expect(dm.syncAgentDesktopMcp()).toEqual(['geri'])
    expect(existsSync(join(h.agentsDir, 'main-one'))).toBe(false)
    const cfg = mcp('geri'); cfg.mcpServers[dm.DESKTOP_MCP_NAME] = { command: 'node', args: ['/elsewhere/proxy.mjs'] }
    writeFileSync(join(h.agentsDir, 'geri', '.mcp.json'), JSON.stringify(cfg))
    expect(dm.syncAgentDesktopMcp()).toEqual(['geri'])
    expect(mcp('geri').mcpServers[dm.DESKTOP_MCP_NAME]).toEqual(dm.desktopMcpEntry('geri'))
  })
})
