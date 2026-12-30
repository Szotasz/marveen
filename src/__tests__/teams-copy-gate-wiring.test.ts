/**
 * TEAMSCOPYGATE2-1218: the outgoing-copy gate on the Teams send tools, sub-agent half: the scaffold injector, a fresh
 * render, and the boot migration (ensureTeamsCopyGate). The scaffold matcher names the same ten tools as the main
 * agent's committed .claude/settings.json, and the hook's own dispatch recognises every one of them.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  agentGetsTeamsCopyGate,
  injectTeamsCopyGate,
  injectSlackCopyGate,
  injectTelegramCopyGate,
  ensureTeamsCopyGate,
  writeAgentSettingsFromProfile,
  agentSettingsPath,
  TEAMS_COPY_GATE_MATCHER,
  SLACK_COPY_GATE_MATCHER,
  TELEGRAM_COPY_GATE_MATCHER,
} from '../web/agent-scaffold.js'
import { loadProfileTemplate } from '../web/profiles.js'
import { MAIN_AGENT_ID } from '../config.js'
import { AGENTS_BASE_DIR } from '../web/agent-config.js'

const TEST_AGENT = 'teams-copy-gate-probe'
const agentRoot = (n: string) => join(AGENTS_BASE_DIR, n)
const TEAMS_SEND_TOOLS = ['reply', 'edit_message', 'create_poll', 'dm_member', 'post_to_channel', 'send_file',
  'send_activity_notification', 'status_update', 'create_planner_task', 'create_channel']
  .map((t) => `mcp__plugin_teams_teams__${t}`)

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
const teamsEntries = (s: Record<string, unknown>) => copyEntries(s).filter((e) => e.matcher === TEAMS_COPY_GATE_MATCHER)

function render(name: string): Record<string, unknown> {
  mkdirSync(join(agentRoot(name), '.claude'), { recursive: true })
  writeAgentSettingsFromProfile(name, loadProfileTemplate('default'))
  return JSON.parse(readFileSync(agentSettingsPath(name), 'utf-8'))
}

describe('scope and matcher', () => {
  it('every sub-agent gets it; the main agent is exempt (it carries the matcher in its project settings)', () => {
    expect(agentGetsTeamsCopyGate(MAIN_AGENT_ID)).toBe(false)
    for (const n of ['social', 'heartbeat-worker', TEST_AGENT]) expect(agentGetsTeamsCopyGate(n)).toBe(true)
    expect(ensureTeamsCopyGate(MAIN_AGENT_ID)).toBe(false)
  })

  it('names the ten Teams send tools, the same matcher as the main agent project settings', () => {
    expect(TEAMS_COPY_GATE_MATCHER.split('|')).toEqual(TEAMS_SEND_TOOLS)
    const main = readFileSync(join(__dirname, '..', '..', '.claude', 'settings.json'), 'utf-8')
    expect(main).toContain(`"matcher": "${TEAMS_COPY_GATE_MATCHER}"`)
  })

  it('a Teams tool that sends no text is not routed to the gate', () => {
    for (const t of ['react', 'list_access', 'close_poll', 'get_thread_history']) {
      expect(new RegExp(`^(${TEAMS_COPY_GATE_MATCHER})$`).test(`mcp__plugin_teams_teams__${t}`)).toBe(false)
    }
  })

  it("the hook's dispatch recognises every tool of the matcher", () => {
    const gate = readFileSync(join(__dirname, '..', '..', 'scripts', 'hooks', 'outgoing-copy-gate.py'), 'utf-8')
    const m = gate.match(/re\.search\(r"teams\.\*__\(([a-z_|]+)\)\$"/)
    expect(m).not.toBeNull()
    expect(m![1].split('|').sort()).toEqual(TEAMS_SEND_TOOLS.map((t) => t.replace('mcp__plugin_teams_teams__', '')).sort())
  })
})

describe('injectTeamsCopyGate', () => {
  it('is idempotent', () => {
    const s: Record<string, unknown> = {}
    injectTeamsCopyGate(s)
    injectTeamsCopyGate(s)
    expect(teamsEntries(s)).toHaveLength(1)
  })

  it('the Telegram, Slack and Teams entries coexist: no injector dedupes another away', () => {
    const s: Record<string, unknown> = {}
    injectTelegramCopyGate(s)
    injectSlackCopyGate(s)
    injectTeamsCopyGate(s)
    injectTelegramCopyGate(s)
    injectSlackCopyGate(s)
    expect(copyEntries(s).map((e) => e.matcher).sort())
      .toEqual([SLACK_COPY_GATE_MATCHER, TEAMS_COPY_GATE_MATCHER, TELEGRAM_COPY_GATE_MATCHER].sort())
  })
})

describe('the final settings file', () => {
  it('a fresh render carries the Teams copy gate', () => {
    expect(teamsEntries(render(TEST_AGENT))).toHaveLength(1)
  })

  it('the migration adds it to an agent scaffolded before it existed, and the other entries stay', () => {
    render(TEST_AGENT)
    const path = agentSettingsPath(TEST_AGENT)
    const s = JSON.parse(readFileSync(path, 'utf-8')) as { hooks: { PreToolUse: Entry[] } }
    s.hooks.PreToolUse = s.hooks.PreToolUse.filter((e) => e.matcher !== TEAMS_COPY_GATE_MATCHER)
    writeFileSync(path, JSON.stringify(s, null, 2))
    expect(teamsEntries(JSON.parse(readFileSync(path, 'utf-8')))).toHaveLength(0)

    expect(ensureTeamsCopyGate(TEST_AGENT)).toBe(true)
    const after = JSON.parse(readFileSync(path, 'utf-8'))
    expect(teamsEntries(after)).toHaveLength(1)
    expect(copyEntries(after).some((e) => e.matcher === TELEGRAM_COPY_GATE_MATCHER)).toBe(true)
    expect(copyEntries(after).some((e) => e.matcher === SLACK_COPY_GATE_MATCHER)).toBe(true)
  })

  it('the migration replaces an earlier, shorter Teams list (TEAMSCOPYGATE3-1218): the gate runs once', () => {
    render(TEST_AGENT)
    const path = agentSettingsPath(TEST_AGENT)
    const s = JSON.parse(readFileSync(path, 'utf-8')) as { hooks: { PreToolUse: Entry[] } }
    const older = TEAMS_COPY_GATE_MATCHER.split('|').slice(0, 6).join('|')
    for (const e of s.hooks.PreToolUse) if (e.matcher === TEAMS_COPY_GATE_MATCHER) e.matcher = older
    // A copy-gate entry that names a Teams tool next to another tool is not an earlier Teams list: it stays.
    const mixed = `${older}|mcp__plugin_slack-channel_slack__reply`
    s.hooks.PreToolUse.push({ ...copyEntries(s)[0], matcher: mixed })
    writeFileSync(path, JSON.stringify(s, null, 2))

    expect(ensureTeamsCopyGate(TEST_AGENT)).toBe(true)
    const matchers = copyEntries(JSON.parse(readFileSync(path, 'utf-8'))).map((e) => e.matcher)
    expect(matchers.filter((m) => m === TEAMS_COPY_GATE_MATCHER)).toHaveLength(1)
    expect(matchers).not.toContain(older)
    expect(matchers).toContain(mixed)
    expect(matchers).toContain(TELEGRAM_COPY_GATE_MATCHER)
    expect(matchers).toContain(SLACK_COPY_GATE_MATCHER)
  })

  it('is a no-op on a wired agent (no rewrite churn at every boot)', () => {
    render(TEST_AGENT)
    expect(ensureTeamsCopyGate(TEST_AGENT)).toBe(false)
  })

  it('an agent without a settings file is left alone', () => {
    expect(ensureTeamsCopyGate(TEST_AGENT)).toBe(false)
    expect(existsSync(agentSettingsPath(TEST_AGENT))).toBe(false)
  })
})

describe('web.ts wiring', () => {
  const src = readFileSync(join(__dirname, '..', 'web.ts'), 'utf-8').replace(/^\s*\/\/.*$/gm, '')
  const call = 'ensureTeamsCopyGate(agentName)'

  it('calls the migration exactly once, in the per-agent boot loop next to the Slack one', () => {
    expect(src.split(call).length - 1).toBe(1)
    const start = src.indexOf('forEachAgentIsolated([MAIN_AGENT_ID, ...listAllAgentNames()], (agentName) => {')
    expect(start).toBeGreaterThan(-1)
    const end = src.indexOf("}, (agentName, err) => logger.warn({ err, agent: agentName }, 'Agent hook backfill failed", start)
    expect(end).toBeGreaterThan(start)
    const loop = src.slice(start, end)
    expect(loop).toContain(call)
    expect(loop).toContain('ensureSlackCopyGate(agentName)')
  })
})
