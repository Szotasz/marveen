/**
 * The outgoing-copy gate on the Discord send tools, sub-agent half: the scaffold injector, a fresh render, and the boot
 * migration (ensureDiscordCopyGate) that adds the matcher to an agent scaffolded before it existed. The main-agent half
 * (the committed .claude/settings.json and the hook's own dispatch) is pinned in copy-gate-main-agent-coverage.test.ts.
 *
 * These assert the FINAL settings file, not only the inject function: a gate whose injector passes but whose migration
 * never runs on an existing agent leaves that agent unaudited.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  agentGetsDiscordCopyGate,
  injectDiscordCopyGate,
  injectTelegramCopyGate,
  ensureDiscordCopyGate,
  writeAgentSettingsFromProfile,
  agentSettingsPath,
  DISCORD_COPY_GATE_MATCHER,
  TELEGRAM_COPY_GATE_MATCHER,
} from '../web/agent-scaffold.js'
import { loadProfileTemplate } from '../web/profiles.js'
import { MAIN_AGENT_ID } from '../config.js'
import { AGENTS_BASE_DIR } from '../web/agent-config.js'

const TEST_AGENT = 'discord-copy-gate-probe'
const agentRoot = (n: string) => join(AGENTS_BASE_DIR, n)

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
const discordEntries = (s: Record<string, unknown>) => copyEntries(s).filter((e) => e.matcher === DISCORD_COPY_GATE_MATCHER)

function render(name: string): Record<string, unknown> {
  mkdirSync(join(agentRoot(name), '.claude'), { recursive: true })
  writeAgentSettingsFromProfile(name, loadProfileTemplate('default'))
  return JSON.parse(readFileSync(agentSettingsPath(name), 'utf-8'))
}

describe('scope', () => {
  it('every sub-agent gets it; the main agent is exempt (it carries the matcher in its project settings)', () => {
    expect(agentGetsDiscordCopyGate(MAIN_AGENT_ID)).toBe(false)
    for (const n of ['social', 'heartbeat-worker', TEST_AGENT]) expect(agentGetsDiscordCopyGate(n)).toBe(true)
  })

  it('the migration never touches the main agent', () => {
    expect(ensureDiscordCopyGate(MAIN_AGENT_ID)).toBe(false)
  })
})

describe('injectDiscordCopyGate', () => {
  it('wires the gate onto the Discord reply AND edit_message tools', () => {
    const s: Record<string, unknown> = {}
    injectDiscordCopyGate(s)
    const [entry] = copyEntries(s)
    expect(entry.matcher).toBe(DISCORD_COPY_GATE_MATCHER)
    expect(String(entry.matcher).split('|')).toEqual([
      'mcp__plugin_discord_discord__reply',
      'mcp__plugin_discord_discord__edit_message',
    ])
  })

  it('is idempotent', () => {
    const s: Record<string, unknown> = {}
    injectDiscordCopyGate(s)
    injectDiscordCopyGate(s)
    expect(discordEntries(s)).toHaveLength(1)
  })

  it('the Telegram and the Discord entry coexist: neither injector dedupes the other away', () => {
    const s: Record<string, unknown> = {}
    injectTelegramCopyGate(s)
    injectDiscordCopyGate(s)
    injectTelegramCopyGate(s)
    expect(copyEntries(s).map((e) => e.matcher).sort()).toEqual([DISCORD_COPY_GATE_MATCHER, TELEGRAM_COPY_GATE_MATCHER].sort())
  })
})

describe('the final settings file', () => {
  it('a fresh render carries the Discord copy gate', () => {
    expect(discordEntries(render(TEST_AGENT))).toHaveLength(1)
  })

  it('the migration adds it to an agent scaffolded before it existed, and the Telegram entry stays', () => {
    render(TEST_AGENT)
    const path = agentSettingsPath(TEST_AGENT)
    const s = JSON.parse(readFileSync(path, 'utf-8')) as { hooks: { PreToolUse: Entry[] } }
    s.hooks.PreToolUse = s.hooks.PreToolUse.filter((e) => e.matcher !== DISCORD_COPY_GATE_MATCHER)
    writeFileSync(path, JSON.stringify(s, null, 2))
    expect(discordEntries(JSON.parse(readFileSync(path, 'utf-8')))).toHaveLength(0)

    expect(ensureDiscordCopyGate(TEST_AGENT)).toBe(true)
    const after = JSON.parse(readFileSync(path, 'utf-8'))
    expect(discordEntries(after)).toHaveLength(1)
    expect(copyEntries(after).some((e) => e.matcher === TELEGRAM_COPY_GATE_MATCHER)).toBe(true)
  })

  it('is a no-op on a wired agent (no rewrite churn at every boot)', () => {
    render(TEST_AGENT)
    expect(ensureDiscordCopyGate(TEST_AGENT)).toBe(false)
  })

  it('an agent without a settings file is left alone', () => {
    expect(ensureDiscordCopyGate(TEST_AGENT)).toBe(false)
    expect(existsSync(agentSettingsPath(TEST_AGENT))).toBe(false)
  })
})

describe('web.ts wiring', () => {
  // The boot loop is the only path that carries the matcher to agents scaffolded before it existed: without this
  // call, the migration tests above pass and no running install is ever patched. Full-line comments are dropped,
  // so a commented-out call does not count.
  const src = readFileSync(join(__dirname, '..', 'web.ts'), 'utf-8').replace(/^\s*\/\/.*$/gm, '')
  const call = 'ensureDiscordCopyGate(agentName)'

  it('calls the migration exactly once', () => {
    expect(src.split(call).length - 1).toBe(1)
  })

  it('the call sits in the per-agent boot loop, next to the Telegram one', () => {
    const start = src.indexOf('forEachAgentIsolated([MAIN_AGENT_ID, ...listAllAgentNames()], (agentName) => {')
    expect(start).toBeGreaterThan(-1)
    const end = src.indexOf("}, (agentName, err) => logger.warn({ err, agent: agentName }, 'Agent hook backfill failed", start)
    expect(end).toBeGreaterThan(start)
    const loop = src.slice(start, end)
    expect(loop).toContain(call)
    expect(loop).toContain('ensureTelegramCopyGate(agentName)')
  })
})
