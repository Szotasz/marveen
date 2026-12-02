/**
 * OWNERSTEP1202: the owner-step gate on the channel reply tools, sub-agent half: the scaffold injector, a fresh render,
 * and the boot migration (ensureOwnerActionGate) that adds the matcher to an agent scaffolded before it existed. The
 * main-agent half (the committed .claude/settings.json) is pinned in project-settings-hook-anchor.test.ts; the gate's
 * own decisions in scripts/__tests__/owner-action-gate.test.py.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  agentGetsOwnerActionGate,
  injectOwnerActionGate,
  injectTelegramCopyGate,
  ensureOwnerActionGate,
  ownerActionGateCommand,
  writeAgentSettingsFromProfile,
  agentSettingsPath,
  OWNER_ACTION_GATE_MATCHER,
  TELEGRAM_COPY_GATE_MATCHER,
} from '../web/agent-scaffold.js'
import { loadProfileTemplate } from '../web/profiles.js'
import { MAIN_AGENT_ID } from '../config.js'
import { AGENTS_BASE_DIR } from '../web/agent-config.js'

const TEST_AGENT = 'owner-action-gate-probe'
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
const gateEntries = (s: Record<string, unknown>) => ptuOf(s).filter((e) => JSON.stringify(e).includes('owner-action-gate.py'))

function render(name: string): Record<string, unknown> {
  mkdirSync(join(agentRoot(name), '.claude'), { recursive: true })
  writeAgentSettingsFromProfile(name, loadProfileTemplate('default'))
  return JSON.parse(readFileSync(agentSettingsPath(name), 'utf-8'))
}

describe('scope', () => {
  it('every sub-agent gets it; the main agent is exempt (it carries the group in its project settings)', () => {
    expect(agentGetsOwnerActionGate(MAIN_AGENT_ID)).toBe(false)
    for (const n of ['social', 'heartbeat-worker', TEST_AGENT]) expect(agentGetsOwnerActionGate(n)).toBe(true)
  })

  it('the migration never touches the main agent', () => {
    expect(ensureOwnerActionGate(MAIN_AGENT_ID)).toBe(false)
  })

  it('the matcher names the reply and edit tools of all three channels', () => {
    expect(OWNER_ACTION_GATE_MATCHER.split('|').sort()).toEqual([
      'mcp__plugin_discord_discord__edit_message', 'mcp__plugin_discord_discord__reply',
      'mcp__plugin_slack-channel_slack__edit_message', 'mcp__plugin_slack-channel_slack__reply',
      'mcp__plugin_telegram_telegram__edit_message', 'mcp__plugin_telegram_telegram__reply',
    ])
  })

  it('the committed project settings carry the same matcher for the main agent', () => {
    const settings = JSON.parse(readFileSync(join(__dirname, '..', '..', '.claude', 'settings.json'), 'utf-8'))
    const groups = (settings.hooks.PreToolUse as Entry[]).filter((e) => JSON.stringify(e).includes('owner-action-gate.py'))
    expect(groups.map((e) => e.matcher)).toEqual([OWNER_ACTION_GATE_MATCHER])
  })
})

describe('failure direction (review 6390, J1)', () => {
  // The owner channel must never go silent because of the gate itself: no fail-closed wrapper (which turns a load
  // error, a missing file or a timeout into a block), and a file guard, since python3 exits 2 on a missing script.
  const commandsOf = (s: Record<string, unknown>) => gateEntries(s)
    .flatMap((e) => (e.hooks as Array<{ command?: string }>).map((h) => String(h.command)))

  it('the sub-agent command is fail-open', () => {
    const s: Record<string, unknown> = {}
    injectOwnerActionGate(s)
    const [cmd] = commandsOf(s)
    expect(cmd).toBe(ownerActionGateCommand())
    expect(cmd.startsWith("bash -c '[ -f ")).toBe(true)
    expect(cmd.endsWith("; exit 0'")).toBe(true)
    expect(cmd).not.toContain('governance-kapu')
  })

  it('the main agent command in the committed project settings is fail-open too', () => {
    const settings = JSON.parse(readFileSync(join(__dirname, '..', '..', '.claude', 'settings.json'), 'utf-8'))
    const [cmd] = commandsOf(settings)
    expect(cmd.startsWith("bash -c '[ -f ")).toBe(true)
    expect(cmd.endsWith("; exit 0'")).toBe(true)
    expect(cmd).not.toContain('governance-kapu')
  })
})

describe('injectOwnerActionGate', () => {
  it('is idempotent', () => {
    const s: Record<string, unknown> = {}
    injectOwnerActionGate(s)
    injectOwnerActionGate(s)
    expect(gateEntries(s)).toHaveLength(1)
    expect(gateEntries(s)[0].matcher).toBe(OWNER_ACTION_GATE_MATCHER)
  })

  it('leaves the copy gate on the same tools alone', () => {
    const s: Record<string, unknown> = {}
    injectTelegramCopyGate(s)
    injectOwnerActionGate(s)
    injectOwnerActionGate(s)
    expect(ptuOf(s).some((e) => e.matcher === TELEGRAM_COPY_GATE_MATCHER && JSON.stringify(e).includes('outgoing-copy-gate.py'))).toBe(true)
    expect(gateEntries(s)).toHaveLength(1)
  })
})

describe('the final settings file', () => {
  it('a fresh render carries the gate', () => {
    expect(gateEntries(render(TEST_AGENT))).toHaveLength(1)
  })

  it('the migration adds it to an agent scaffolded before it existed', () => {
    render(TEST_AGENT)
    const path = agentSettingsPath(TEST_AGENT)
    const s = JSON.parse(readFileSync(path, 'utf-8')) as { hooks: { PreToolUse: Entry[] } }
    s.hooks.PreToolUse = s.hooks.PreToolUse.filter((e) => !JSON.stringify(e).includes('owner-action-gate.py'))
    writeFileSync(path, JSON.stringify(s, null, 2))
    expect(ensureOwnerActionGate(TEST_AGENT)).toBe(true)
    expect(gateEntries(JSON.parse(readFileSync(path, 'utf-8')))).toHaveLength(1)
  })

  it('is a no-op on a wired agent (no rewrite churn at every boot)', () => {
    render(TEST_AGENT)
    expect(ensureOwnerActionGate(TEST_AGENT)).toBe(false)
  })

  it('an agent without a settings file is left alone', () => {
    expect(ensureOwnerActionGate(TEST_AGENT)).toBe(false)
    expect(existsSync(agentSettingsPath(TEST_AGENT))).toBe(false)
  })
})

describe('web.ts wiring', () => {
  const src = readFileSync(join(__dirname, '..', 'web.ts'), 'utf-8').replace(/^\s*\/\/.*$/gm, '')
  const call = 'ensureOwnerActionGate(agentName)'

  it('calls the migration exactly once, in the per-agent boot loop', () => {
    expect(src.split(call).length - 1).toBe(1)
    const start = src.indexOf('forEachAgentIsolated([MAIN_AGENT_ID, ...listAllAgentNames()], (agentName) => {')
    const end = src.indexOf("}, (agentName, err) => logger.warn({ err, agent: agentName }, 'Agent hook backfill failed", start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    expect(src.slice(start, end)).toContain(call)
  })
})
