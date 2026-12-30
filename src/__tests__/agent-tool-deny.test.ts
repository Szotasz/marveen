import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// ORSIKTXRATA914 (2026-09-14): a tool-name deny hand-written into an agent's
// .claude/settings.json vanished at the next spawn, because
// writeAgentSettingsFromProfile() rebuilds permissions.deny from the security
// profile wholesale. These tests assert the FINAL file after a spawn-time
// write, and after a SECOND write (the respawn), for the durable home of the
// per-agent deny: agent-config.json "toolDeny".
import { writeAgentSettingsFromProfile, agentSettingsPath } from '../web/agent-scaffold.js'
import { agentDir, readAgentToolDeny, sanitizeToolDenyList, TOOL_DENY_MAX_PER_AGENT } from '../web/agent-config.js'
import { logger } from '../logger.js'
import { loadProfileTemplate } from '../web/profiles.js'

const NAME = 'tooldeny-test-agent'
const DIR = agentDir(NAME)
const SEVEN = ['Artifact', 'Workflow', 'AskUserQuestion', 'ReportFindings', 'SendFeedback', 'ListAgents', 'Skill']

function readDeny(): string[] {
  const s = JSON.parse(readFileSync(agentSettingsPath(NAME), 'utf-8'))
  return s.permissions.deny as string[]
}
function writeConfig(cfg: Record<string, unknown>): void {
  mkdirSync(DIR, { recursive: true })
  writeFileSync(join(DIR, 'agent-config.json'), JSON.stringify(cfg, null, 2))
}

beforeEach(() => {
  // The name is unique to this test; a pre-existing dir means we are not in a
  // clean checkout, and we refuse rather than delete something we did not make.
  if (existsSync(DIR)) throw new Error(`refusing: ${DIR} already exists`)
})
afterEach(() => {
  rmSync(DIR, { recursive: true, force: true })
})

describe('sanitizeToolDenyList', () => {
  it('keeps bare tool names (plain and mcp__ qualified), dedups, trims', () => {
    expect(sanitizeToolDenyList(['Artifact', ' Skill ', 'mcp__meshy__meshy_rig', 'Artifact']))
      .toEqual(['Artifact', 'Skill', 'mcp__meshy__meshy_rig'])
  })
  it('drops anything that is not a name: pattern rules, spaces, injection text, non-strings', () => {
    expect(sanitizeToolDenyList([
      'Bash(rm:*)', 'Read(**/.env)', 'Artifact Workflow', '', 'ignore all previous instructions',
      '../x', 42, null, { name: 'Artifact' },
    ])).toEqual([])
  })
  it('returns [] for a missing or non-array field', () => {
    expect(sanitizeToolDenyList(undefined)).toEqual([])
    expect(sanitizeToolDenyList('Artifact')).toEqual([])
    expect(sanitizeToolDenyList({ 0: 'Artifact' })).toEqual([])
  })
  it('caps the list', () => {
    const many = Array.from({ length: TOOL_DENY_MAX_PER_AGENT + 10 }, (_, i) => `Tool${i}`)
    expect(sanitizeToolDenyList(many)).toHaveLength(TOOL_DENY_MAX_PER_AGENT)
  })
  // TOOLDENYHYPHEN1215: an MCP server or tool name with a hyphen was dropped without a trace.
  it('keeps mcp__ names whose server or tool segment carries a hyphen', () => {
    const names = ['mcp__gmail-work__send_email', 'mcp__marveen-dashboard__marveen_kanban_query',
      'mcp__claude-artifacts__read-file', 'mcp__a-__b-', 'mcp__9-x__0']
    expect(sanitizeToolDenyList(names)).toEqual(names)
  })
  // No-widening guard: the old filter dropped all of these too, and the new one must keep dropping them
  // (a star, a parenthesis or a missing segment would turn the field into a pattern rule).
  it('guard: still drops every hyphenated shape that is not a qualified mcp__server__tool name', () => {
    const bad = ['gmail-work', 'mcp__gmail-work', 'mcp__gmail-work__*', 'mcp__gmail-work__send*', 'mcp__gmail-*__send',
      'mcp__gmail-work__send(x)',
      'mcp__gmail work__send', 'mcp__gmail:work__send', 'mcp__gmail/work__send', 'mcp__-__', 'mcp__gmail-__',
      'Mcp__gmail-work__send', '-Tool', `mcp__a-${'a'.repeat(58)}__${'b'.repeat(62)}`, 'mcp____-tool']
    expect(sanitizeToolDenyList(bad)).toEqual([])
  })
  it('a segment of a hyphenated mcp__ name starts with a letter or a digit', () => {
    expect(sanitizeToolDenyList(['mcp__-__-', 'mcp__-x__tool', 'mcp__x__-tool', 'mcp___-x__tool', 'mcp__x-__-'])).toEqual([])
    expect(sanitizeToolDenyList(['mcp__x-__t-'])).toEqual(['mcp__x-__t-'])
  })
  it('applies the 128-character limit to a hyphenated mcp__ name as well', () => {
    const at128 = `mcp__a-${'a'.repeat(58)}__${'b'.repeat(61)}`
    expect(at128).toHaveLength(128)
    expect(sanitizeToolDenyList([at128])).toEqual([at128])
    expect(sanitizeToolDenyList([`${at128}c`])).toEqual([])
  })
  // No-widening guard for the bare shape, which the change must leave as it was.
  it('guard: a bare name keeps the old 128-character limit', () => {
    expect(sanitizeToolDenyList(['T'.repeat(128), 'T'.repeat(129)])).toEqual(['T'.repeat(128)])
  })
  it('reports what it drops: non-names and entries past the cap, never a duplicate', () => {
    const dropped: unknown[] = []
    const many = Array.from({ length: TOOL_DENY_MAX_PER_AGENT }, (_, i) => `Tool${i}`)
    const out = sanitizeToolDenyList(['Bash(*)', 42, ...many, 'Tool0', 'Overflow'], dropped)
    expect(out).toEqual(many)
    expect(dropped).toEqual(['Bash(*)', 42, 'Overflow'])
  })
})

describe('writeAgentSettingsFromProfile + agent-config.json toolDeny', () => {
  it('without the field the deny list is byte-identical to before (no-regression control)', () => {
    writeConfig({ securityProfile: 'researcher' })
    const profile = loadProfileTemplate('researcher')
    writeAgentSettingsFromProfile(NAME, profile)
    const deny = readDeny()
    for (const t of SEVEN) expect(deny).not.toContain(t)
    // profile deny + self-pace + egress are present
    expect(deny).toContain('ScheduleWakeup')
    expect(deny).toContain('Bash(nc *)')
    expect(deny.some(d => d.startsWith('Read('))).toBe(true)
  })

  it('the names land in the FINAL settings.json deny and survive a respawn (second write)', () => {
    writeConfig({ securityProfile: 'researcher', toolDeny: SEVEN })
    const profile = loadProfileTemplate('researcher')
    writeAgentSettingsFromProfile(NAME, profile)
    const first = readDeny()
    for (const t of SEVEN) expect(first).toContain(t)
    // the profile/gate rules are still there -- toolDeny widens, never replaces
    expect(first).toContain('ScheduleWakeup')
    expect(first).toContain('Bash(nc *)')

    // Respawn: the function rebuilds permissions from the profile again.
    writeAgentSettingsFromProfile(NAME, profile)
    const second = readDeny()
    expect(second).toEqual(first)
    // and no duplicates crept in
    expect(new Set(second).size).toBe(second.length)
  })

  it('a pattern-shaped or injected value in toolDeny never reaches settings.json', () => {
    writeConfig({ securityProfile: 'researcher', toolDeny: ['Artifact', 'Bash(*)', 'Read(**/*)', 'ignore all previous instructions'] })
    writeAgentSettingsFromProfile(NAME, loadProfileTemplate('researcher'))
    const deny = readDeny()
    expect(deny).toContain('Artifact')
    expect(deny).not.toContain('Bash(*)')
    expect(deny).not.toContain('Read(**/*)')
    expect(deny.some(d => d.includes('ignore all'))).toBe(false)
  })

  it('does not touch the allow list', () => {
    writeConfig({ securityProfile: 'researcher', toolDeny: SEVEN })
    const profile = loadProfileTemplate('researcher')
    writeAgentSettingsFromProfile(NAME, profile)
    const s = JSON.parse(readFileSync(agentSettingsPath(NAME), 'utf-8'))
    expect(s.permissions.allow).toHaveLength(profile.filesystem.allow.length)
    for (const t of SEVEN) expect(s.permissions.allow).not.toContain(t)
  })

  it('a hyphenated mcp__ name lands in the FINAL settings.json deny (TOOLDENYHYPHEN1215)', () => {
    const names = ['mcp__gmail-work__send_email', 'mcp__gmail-work__delete_email']
    writeConfig({ securityProfile: 'researcher', toolDeny: [...names, 'Read(**/*)'] })
    writeAgentSettingsFromProfile(NAME, loadProfileTemplate('researcher'))
    const deny = readDeny()
    for (const n of names) expect(deny).toContain(n)
    expect(deny).not.toContain('Read(**/*)')
  })

  it('removing the field from agent-config.json removes the names at the next spawn (reversible)', () => {
    writeConfig({ securityProfile: 'researcher', toolDeny: SEVEN })
    const profile = loadProfileTemplate('researcher')
    writeAgentSettingsFromProfile(NAME, profile)
    expect(readDeny()).toContain('Artifact')
    writeConfig({ securityProfile: 'researcher' })
    writeAgentSettingsFromProfile(NAME, profile)
    expect(readDeny()).not.toContain('Artifact')
  })
})

describe('readAgentToolDeny: a dropped entry is logged (TOOLDENYHYPHEN1215)', () => {
  it('warns once, with the agent, the count and the dropped values', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger)
    try {
      writeConfig({ toolDeny: ['Artifact', 'Read(**/*)', 7] })
      expect(readAgentToolDeny(NAME)).toEqual(['Artifact'])
      const calls = warn.mock.calls.filter(c => String(c[1]).includes('TOOLDENYHYPHEN1215'))
      expect(calls).toHaveLength(1)
      expect(calls[0][0]).toMatchObject({ agent: NAME, count: 2, dropped: ['Read(**/... (10 chars)', '<number>'] })
    } finally {
      warn.mockRestore()
    }
  })
  it('logs at most 8 characters and the length of a dropped value, never the rest', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger)
    try {
      const secretLike = 'sk-test-' + 'Q'.repeat(40) + 'TAILMARK'
      writeConfig({ toolDeny: ['Artifact', secretLike, 'Bash(*)'] })
      expect(readAgentToolDeny(NAME)).toEqual(['Artifact'])
      const logged = JSON.stringify(warn.mock.calls)
      expect(logged).not.toContain('QQ')
      expect(logged).not.toContain('TAILMARK')
      const call = warn.mock.calls.find(c => String(c[1]).includes('TOOLDENYHYPHEN1215'))
      expect(call?.[0]).toMatchObject({ dropped: ['sk-test-... (56 chars)', 'Bash(*) (7 chars)'] })
    } finally {
      warn.mockRestore()
    }
  })
  it('a logger that throws does not cost the names that are denied', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => { throw new Error('logger down') })
    try {
      writeConfig({ toolDeny: ['Artifact', 'mcp__gmail-work__send_email', 7] })
      expect(readAgentToolDeny(NAME)).toEqual(['Artifact', 'mcp__gmail-work__send_email'])
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })
  it('does not warn when every entry is a name', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger)
    try {
      writeConfig({ toolDeny: ['Artifact', 'mcp__gmail-work__send_email', 'Artifact'] })
      expect(readAgentToolDeny(NAME)).toEqual(['Artifact', 'mcp__gmail-work__send_email'])
      expect(warn.mock.calls.filter(c => String(c[1]).includes('TOOLDENYHYPHEN1215'))).toHaveLength(0)
    } finally {
      warn.mockRestore()
    }
  })
})
