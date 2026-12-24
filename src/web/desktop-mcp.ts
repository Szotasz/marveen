// DESKTOPLEASE1206 phase 3b: the marveen-desktop entry of a sub-agent's .mcp.json. Every sub-agent that some
// desktop allows (a disabled desktop counts too) gets it; every other one loses it; the agent's other servers stay.
// The entry runs this install's scripts/desktop-mcp/desktop-proxy.mjs with node and names the agent in
// MARVEEN_AGENT_NAME; it carries no token, no lease key and no endpoint (the proxy reads those at run time). A
// running agent sees a change at its next start.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'
import { AGENTS_BASE_DIR, listAgentNames, readJsonObjectForWrite } from './agent-config.js'
import { writeMcpJsonFile } from './atomic-write.js'
import { WEBSEARCH_ENVELOPE_SCRIPT, matcherCoversTool } from './agent-scaffold.js'
import { listDesktops, parseDesktopAgents } from './desktops.js'

export const DESKTOP_MCP_NAME = 'marveen-desktop'

export function desktopProxyPath(): string {
  return join(PROJECT_ROOT, 'scripts', 'desktop-mcp', 'desktop-proxy.mjs')
}

export const DESKTOP_PROXY_TOOLS = ['desktop_list', 'desktop_lease', 'desktop_release', 'desktop_tools', 'desktop_call'] as const

export function desktopToolNames(): string[] {
  return DESKTOP_PROXY_TOOLS.map((t) => `mcp__${DESKTOP_MCP_NAME}__${t}`)
}

/** True only if settings carry a PostToolUse envelope hook whose matcher covers every desktop tool. */
export function desktopEnvelopeCovered(settings: unknown): boolean {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false
  const hooks = (settings as { hooks?: unknown }).hooks
  if (!hooks || typeof hooks !== 'object') return false
  const post = (hooks as { PostToolUse?: unknown }).PostToolUse
  if (!Array.isArray(post)) return false
  const names = desktopToolNames()
  const covered = new Set<string>()
  for (const g of post as Array<{ matcher?: unknown; hooks?: unknown } | null>) {
    if (!g || typeof g !== 'object' || !Array.isArray(g.hooks)) continue
    const has = g.hooks.some((h: any) => h && typeof h.command === 'string' && h.command.includes(WEBSEARCH_ENVELOPE_SCRIPT))
    if (!has) continue
    for (const n of names) if (matcherCoversTool(g.matcher, n)) covered.add(n)
  }
  return names.every((n) => covered.has(n))
}

/** The MCP server entry of one agent: the install's own proxy script, told which agent runs it. No secret. */
export function desktopMcpEntry(agent: string): { command: string; args: string[]; env: Record<string, string> } {
  return { command: 'node', args: [desktopProxyPath()], env: { MARVEEN_AGENT_NAME: agent } }
}

/** The agents whose .mcp.json changed. */
export function syncAgentDesktopMcp(): string[] {
  const wanted = new Set<string>()
  for (const d of listDesktops()) for (const agent of parseDesktopAgents(d.allowed_agents)) wanted.add(agent)
  const changed: string[] = []
  for (const agent of listAgentNames()) {
    const mcpPath = join(AGENTS_BASE_DIR, agent, '.mcp.json')
    if (!existsSync(join(AGENTS_BASE_DIR, agent))) continue
    let cfg: Record<string, unknown>
    try { cfg = readJsonObjectForWrite(mcpPath) } catch { continue }
    const servers = (cfg.mcpServers && typeof cfg.mcpServers === 'object' ? cfg.mcpServers : {}) as Record<string, unknown>
    const has = Object.prototype.hasOwnProperty.call(servers, DESKTOP_MCP_NAME)
    let allowed = wanted.has(agent)
    if (allowed) {
      let settings: unknown
      try { settings = JSON.parse(readFileSync(join(AGENTS_BASE_DIR, agent, '.claude', 'settings.json'), 'utf-8')) } catch { settings = undefined }
      if (!desktopEnvelopeCovered(settings)) {
        allowed = false
        console.warn(`desktop MCP withheld from agent ${agent}: no PostToolUse envelope hook covers every desktop tool`)
      }
    }
    if (allowed) {
      const entry = desktopMcpEntry(agent)
      if (has && JSON.stringify(servers[DESKTOP_MCP_NAME]) === JSON.stringify(entry)) continue
      cfg.mcpServers = { ...servers, [DESKTOP_MCP_NAME]: entry }
    } else {
      if (!has) continue
      const { [DESKTOP_MCP_NAME]: _gone, ...rest } = servers
      cfg.mcpServers = rest
    }
    writeMcpJsonFile(mcpPath, JSON.stringify(cfg, null, 2))
    changed.push(agent)
  }
  return changed
}

export const desktopMcpDeps: { sync: () => string[] } = { sync: () => syncAgentDesktopMcp() }
