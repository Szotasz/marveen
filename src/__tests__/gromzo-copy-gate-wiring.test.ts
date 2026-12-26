/**
 * GROMZOCOPYGATE1218: the outgoing-copy gate on the gromzo-channel plugin's reply. Measured 2026-12-18: neither the
 * main agent's committed .claude/settings.json nor the agent scaffold routed the tool to the gate, so a Claude agent's
 * Gromzo reply went out unaudited although the hook's gromzo branch would have read it. Covered here: the matcher in
 * both places, the hook's dispatch, the scaffold injector, a fresh render and the boot migration (ensureGromzoCopyGate).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  agentGetsGromzoCopyGate,
  injectGromzoCopyGate,
  injectTeamsCopyGate,
  injectSlackCopyGate,
  injectTelegramCopyGate,
  ensureGromzoCopyGate,
  writeAgentSettingsFromProfile,
  agentSettingsPath,
  GROMZO_COPY_GATE_MATCHER,
  TEAMS_COPY_GATE_MATCHER,
  SLACK_COPY_GATE_MATCHER,
  TELEGRAM_COPY_GATE_MATCHER,
} from '../web/agent-scaffold.js'
import { loadProfileTemplate } from '../web/profiles.js'
import { MAIN_AGENT_ID } from '../config.js'
import { AGENTS_BASE_DIR } from '../web/agent-config.js'

const TEST_AGENT = 'gromzo-copy-gate-probe'
const agentRoot = (n: string) => join(AGENTS_BASE_DIR, n)
// The plugin's MCP server is "gromzo", the plugin "gromzo-channel" (gromzo-marketplace.ts GROMZO_PLUGIN_KEY); the same
// tool name the ledger and the reply guard already use (scripts/hooks/ledger-outbound.py GROMZO_REPLY_TOOL).
const GROMZO_REPLY = 'mcp__plugin_gromzo-channel_gromzo__reply'
// GROMZODECISIONCOPYGATE1218: the plugin's decision card (title, body, options).
const GROMZO_DECISION = 'mcp__plugin_gromzo-channel_gromzo__decision_post'
// The #3635 matcher, before decision_post joined: a settings file migrated in between carries it.
const LEGACY_MATCHER = 'mcp__plugin_gromzo-channel_gromzo__reply'

function cleanup(): void {
  const root = agentRoot(TEST_AGENT)
  if (!existsSync(root)) return
  if (!root.startsWith(join(AGENTS_BASE_DIR, TEST_AGENT))) throw new Error(`refusing: ${root} is outside the agents base dir`)
  if (existsSync(join(root, 'CLAUDE.md')) || existsSync(join(root, 'HANDOFF.md'))) {
    throw new Error(`refusing: ${root} looks like a live agent, not a test checkout`)
  }
  rmSync(root, { recursive: true, force: true })
}
beforeEach(cleanup)
afterEach(cleanup)

type Entry = { matcher?: unknown; hooks?: unknown }
const ptuOf = (s: Record<string, unknown>) => ((s.hooks as Record<string, unknown>).PreToolUse ?? []) as Entry[]
const copyEntries = (s: Record<string, unknown>) => ptuOf(s).filter((e) => JSON.stringify(e).includes('outgoing-copy-gate.py'))
const gromzoEntries = (s: Record<string, unknown>) => copyEntries(s).filter((e) => e.matcher === GROMZO_COPY_GATE_MATCHER)
const routed = (matcher: unknown, tool: string) => typeof matcher === 'string' && new RegExp(`^(${matcher})$`).test(tool)

function render(name: string): Record<string, unknown> {
  mkdirSync(join(agentRoot(name), '.claude'), { recursive: true })
  writeAgentSettingsFromProfile(name, loadProfileTemplate('default'))
  return JSON.parse(readFileSync(agentSettingsPath(name), 'utf-8'))
}

describe('scope and matcher', () => {
  it('every sub-agent gets it; the main agent is exempt (it carries the matcher in its project settings)', () => {
    expect(agentGetsGromzoCopyGate(MAIN_AGENT_ID)).toBe(false)
    for (const n of ['social', 'heartbeat-worker', TEST_AGENT]) expect(agentGetsGromzoCopyGate(n)).toBe(true)
    expect(ensureGromzoCopyGate(MAIN_AGENT_ID)).toBe(false)
  })

  it('names the plugin reply and decision_post tools, and the main agent project settings route both to the copy gate', () => {
    for (const tool of [GROMZO_REPLY, GROMZO_DECISION]) {
      expect(routed(GROMZO_COPY_GATE_MATCHER, tool), tool).toBe(true)
      const main = JSON.parse(readFileSync(join(__dirname, '..', '..', '.claude', 'settings.json'), 'utf-8')) as
        { hooks: { PreToolUse: Entry[] } }
      const gated = main.hooks.PreToolUse.filter((e) => JSON.stringify(e).includes('outgoing-copy-gate.py') && routed(e.matcher, tool))
      expect(gated, tool).toHaveLength(1)
      expect(gated[0].matcher).toBe(GROMZO_COPY_GATE_MATCHER)
    }
  })

  it('the plugin tools that send no text are not routed to the gate', () => {
    for (const t of ['typing', 'download_attachment', 'history']) expect(routed(GROMZO_COPY_GATE_MATCHER, `mcp__plugin_gromzo-channel_gromzo__${t}`)).toBe(false)
  })

  it("the hook's dispatch recognises the tool", () => {
    const gate = readFileSync(join(__dirname, '..', '..', 'scripts', 'hooks', 'outgoing-copy-gate.py'), 'utf-8')
    const m = gate.match(/if re\.search\(r"(gromzo[^"]*)", tool, re\.I\):\n(?:\s*#.*\n)*\s*channel_gate\(tool_input, "Gromzo"/)
    expect(m).not.toBeNull()
    expect(new RegExp(m![1], 'i').test(GROMZO_REPLY)).toBe(true)
    expect(new RegExp(m![1], 'i').test(GROMZO_DECISION)).toBe(true)
  })
})

describe('injectGromzoCopyGate', () => {
  it('is idempotent', () => {
    const s: Record<string, unknown> = {}
    injectGromzoCopyGate(s)
    injectGromzoCopyGate(s)
    expect(gromzoEntries(s)).toHaveLength(1)
  })

  it('the Telegram, Slack, Teams and Gromzo entries coexist: no injector dedupes another away', () => {
    const s: Record<string, unknown> = {}
    injectTelegramCopyGate(s)
    injectSlackCopyGate(s)
    injectTeamsCopyGate(s)
    injectGromzoCopyGate(s)
    injectTelegramCopyGate(s)
    injectSlackCopyGate(s)
    injectTeamsCopyGate(s)
    expect(copyEntries(s).map((e) => e.matcher).sort())
      .toEqual([GROMZO_COPY_GATE_MATCHER, SLACK_COPY_GATE_MATCHER, TEAMS_COPY_GATE_MATCHER, TELEGRAM_COPY_GATE_MATCHER].sort())
  })

  // GROMZODECISIONGATEMUT1218: only an entry whose every tool is a Gromzo tool is the Gromzo entry. A copy-gate entry
  // that names a Gromzo tool beside another channel's tool is someone else's, and the injector leaves it in place.
  it('an entry naming a Gromzo tool beside another tool is not taken for the Gromzo entry, and stays', () => {
    const mixed = `${GROMZO_REPLY}|mcp__plugin_telegram_telegram__reply`
    const s: Record<string, unknown> = {}
    injectGromzoCopyGate(s)
    const ptu = ptuOf(s)
    ptu.unshift({ ...ptu[0], matcher: mixed })
    injectGromzoCopyGate(s)
    const matchers = copyEntries(s).map((e) => e.matcher)
    expect(matchers).toContain(mixed)
    expect(matchers.filter((m) => m === GROMZO_COPY_GATE_MATCHER)).toHaveLength(1)
  })
})

describe('the final settings file', () => {
  it('a fresh render carries the Gromzo copy gate', () => {
    expect(gromzoEntries(render(TEST_AGENT))).toHaveLength(1)
  })

  it('the migration adds it to an agent scaffolded before it existed, and the other entries stay', () => {
    render(TEST_AGENT)
    const path = agentSettingsPath(TEST_AGENT)
    const s = JSON.parse(readFileSync(path, 'utf-8')) as { hooks: { PreToolUse: Entry[] } }
    s.hooks.PreToolUse = s.hooks.PreToolUse.filter((e) => e.matcher !== GROMZO_COPY_GATE_MATCHER)
    writeFileSync(path, JSON.stringify(s, null, 2))
    expect(gromzoEntries(JSON.parse(readFileSync(path, 'utf-8')))).toHaveLength(0)

    expect(ensureGromzoCopyGate(TEST_AGENT)).toBe(true)
    const after = JSON.parse(readFileSync(path, 'utf-8'))
    expect(gromzoEntries(after)).toHaveLength(1)
    for (const m of [TELEGRAM_COPY_GATE_MATCHER, SLACK_COPY_GATE_MATCHER, TEAMS_COPY_GATE_MATCHER]) {
      expect(copyEntries(after).some((e) => e.matcher === m)).toBe(true)
    }
  })

  it('the migration replaces the reply-only entry of #3635: one Gromzo entry, routing decision_post too', () => {
    render(TEST_AGENT)
    const path = agentSettingsPath(TEST_AGENT)
    const s = JSON.parse(readFileSync(path, 'utf-8')) as { hooks: { PreToolUse: Entry[] } }
    for (const e of s.hooks.PreToolUse) if (e.matcher === GROMZO_COPY_GATE_MATCHER) e.matcher = LEGACY_MATCHER
    writeFileSync(path, JSON.stringify(s, null, 2))

    expect(ensureGromzoCopyGate(TEST_AGENT)).toBe(true)
    const after = JSON.parse(readFileSync(path, 'utf-8'))
    const gated = (tool: string) => copyEntries(after).filter((e) => routed(e.matcher, tool))
    expect(gated(GROMZO_REPLY)).toHaveLength(1)
    expect(gated(GROMZO_DECISION)).toHaveLength(1)
    expect(copyEntries(after).some((e) => e.matcher === LEGACY_MATCHER)).toBe(false)
    expect(ensureGromzoCopyGate(TEST_AGENT)).toBe(false)
  })

  it('is a no-op on a wired agent (no rewrite churn at every boot)', () => {
    render(TEST_AGENT)
    expect(ensureGromzoCopyGate(TEST_AGENT)).toBe(false)
  })

  it('an agent without a settings file is left alone', () => {
    expect(ensureGromzoCopyGate(TEST_AGENT)).toBe(false)
    expect(existsSync(agentSettingsPath(TEST_AGENT))).toBe(false)
  })
})

describe('web.ts wiring', () => {
  const src = readFileSync(join(__dirname, '..', 'web.ts'), 'utf-8').replace(/^\s*\/\/.*$/gm, '')
  const call = 'ensureGromzoCopyGate(agentName)'

  it('calls the migration exactly once, in the per-agent boot loop next to the Teams one', () => {
    expect(src.split(call).length - 1).toBe(1)
    const start = src.indexOf('forEachAgentIsolated([MAIN_AGENT_ID, ...listAllAgentNames()], (agentName) => {')
    expect(start).toBeGreaterThan(-1)
    const end = src.indexOf("}, (agentName, err) => logger.warn({ err, agent: agentName }, 'Agent hook backfill failed", start)
    expect(end).toBeGreaterThan(start)
    const loop = src.slice(start, end)
    expect(loop).toContain(call)
    expect(loop).toContain('ensureTeamsCopyGate(agentName)')
  })
})
