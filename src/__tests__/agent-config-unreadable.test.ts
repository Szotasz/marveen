// QUOTAROTGROUP1223: a plan field that cannot be read looks like "no plan" to readAgentClaudePlan, so a group could land on
// a plan somebody is on. agentConfigUnreadable tells the two apart.
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-agent-config-unreadable-'))
vi.mock('../config.js', () => ({ PROJECT_ROOT: tmpRoot, STORE_DIR: join(tmpRoot, 'store'), MAIN_AGENT_ID: 'agent-a', DEFAULT_AGENT_MODEL: 'claude-opus-5', APP_TZ: 'Europe/Budapest' }))

const { agentConfigUnreadable, readAgentClaudePlan } = await import('../web/agent-config.js')

describe('agentConfigUnreadable', () => {
  it.each([
    ['a plan field', '{"claudePlan":"team"}', false, 'team'],
    ['no plan field', '{}', false, null],
    ['no file', null, false, null],
    ['cut off JSON', '{"claudePlan":"team"', true, null],
    ['no object', '[]', true, null],
    ['an empty file, which is no config yet', '', false, null],
  ])('%s', (label, content, unreadable, planId) => {
    const name = label.replace(/\W/g, '-').toLowerCase()
    const dir = join(tmpRoot, 'agents', name)
    mkdirSync(dir, { recursive: true })
    if (content !== null) writeFileSync(join(dir, 'agent-config.json'), content)
    expect([agentConfigUnreadable(name), readAgentClaudePlan(name)]).toEqual([unreadable, planId])
  })
})
