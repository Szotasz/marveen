// AGENTRIGHTS1222 (kanban 99b029fa, L2): the per-agent rights model. Pure reads; nothing consumes it yet.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  RIGHT_MODES, TOPICS, effectiveRight, isRightMode, modeFromLegacyLevel, strictestMode, parseRightsFile, topicById,
  minimalRightsRows, type TopicDef,
} from '../web/agent-rights.js'

let dir: string
let file: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agent-rights-')); file = join(dir, 'agent-rights.json') })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const write = (obj: unknown) => writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj))
const rows = (agent: string, rights: Record<string, unknown>) => ({ version: 1, agents: { [agent]: { rights } } })
const legacy = (n: number | null) => (_c: string) => n

describe('modes', () => {
  it('there are exactly the six modes, off first', () => {
    expect([...RIGHT_MODES]).toEqual(['off', 'dashboard_approval', 'telegram_approval', 'main_agent_approval', 'autonomous_limited', 'autonomous_full'])
    expect(isRightMode('off')).toBe(true)
    expect(isRightMode('root')).toBe(false)
    expect(isRightMode(3)).toBe(false)
    expect(isRightMode(undefined)).toBe(false)
  })
  it('the legacy levels map 1 -> off, 2 -> dashboard approval, 3 -> autonomous full', () => {
    expect(modeFromLegacyLevel(1)).toBe('off')
    expect(modeFromLegacyLevel(2)).toBe('dashboard_approval')
    expect(modeFromLegacyLevel(3)).toBe('autonomous_full')
  })
  it('strictestMode picks the lowest', () => {
    expect(strictestMode('autonomous_full', 'dashboard_approval', 'telegram_approval')).toBe('dashboard_approval')
  })
})

describe('topics', () => {
  it('the first stage has the six owner priorities, each with members and a default', () => {
    expect(TOPICS.map((t) => t.id)).toEqual(['web_access', 'email_send', 'agent_create', 'instructions_self', 'instructions_other', 'team', 'auth_plan'])
    for (const t of TOPICS) {
      expect(t.members.length).toBeGreaterThan(0)
      expect(isRightMode(t.defaultMode)).toBe(true)
      for (const m of t.readyModes) expect(isRightMode(m)).toBe(true)
    }
  })
  it('the email topic keeps the draft as a routine member and the send as sensitive', () => {
    const t = topicById('email_send')!
    expect(t.members.find((m) => m.id === 'email_draft')?.kind).toBe('routine')
    expect(t.members.find((m) => m.id === 'email_send')?.kind).toBe('sensitive')
  })
  it('the topic table is frozen all the way down: nothing at runtime can widen it', () => {
    expect(Object.isFrozen(TOPICS)).toBe(true)
    for (const t of TOPICS) {
      expect(Object.isFrozen(t)).toBe(true)
      expect(Object.isFrozen(t.members)).toBe(true)
      for (const m of t.members) expect(Object.isFrozen(m)).toBe(true)
    }
  })
})

describe('effectiveRight: nothing set means today\'s behaviour', () => {
  it('no file: every topic reads its default', () => {
    const d = { path: join(dir, 'nincs.json'), legacyLevel: legacy(3) }
    expect(effectiveRight('code-chloe', 'agent_create', d)).toMatchObject({ mode: 'dashboard_approval', source: 'default' })
    expect(effectiveRight('code-chloe', 'team', d)).toMatchObject({ mode: 'off', source: 'default' })
    expect(effectiveRight('code-chloe', 'instructions_self', d)).toMatchObject({ mode: 'dashboard_approval', source: 'default', ready: false })
    expect(effectiveRight('code-chloe', 'instructions_other', d)).toMatchObject({ mode: 'off', source: 'default' })
    expect(effectiveRight('code-chloe', 'web_access', d)).toMatchObject({ mode: 'autonomous_limited', source: 'default' })
  })
  it('the email topic follows the fleet level of the autonomy config', () => {
    const p = join(dir, 'nincs.json')
    expect(effectiveRight('a', 'email_send', { path: p, legacyLevel: legacy(3) })).toMatchObject({ mode: 'autonomous_full', source: 'legacy-default' })
    expect(effectiveRight('a', 'email_send', { path: p, legacyLevel: legacy(2) })).toMatchObject({ mode: 'dashboard_approval', source: 'legacy-default' })
    expect(effectiveRight('a', 'email_send', { path: p, legacyLevel: legacy(1) })).toMatchObject({ mode: 'off', source: 'legacy-default' })
  })
  it('a missing or unreadable legacy level reads off, never more permissive', () => {
    expect(effectiveRight('a', 'email_send', { path: join(dir, 'nincs.json'), legacyLevel: legacy(null) })).toMatchObject({ mode: 'off', source: 'fail-closed' })
  })
  it('an agent without a row reads the default even when others have rows', () => {
    write(rows('masik', { agent_create: { mode: 'off' } }))
    expect(effectiveRight('code-chloe', 'agent_create', { path: file })).toMatchObject({ mode: 'dashboard_approval', source: 'default' })
  })
})

describe('effectiveRight: an agent row', () => {
  it('reads the agent\'s own mode, any of the six', () => {
    for (const mode of RIGHT_MODES) {
      write(rows('code-chloe', { agent_create: { mode } }))
      expect(effectiveRight('code-chloe', 'agent_create', { path: file })).toMatchObject({ mode, source: 'agent' })
    }
  })
  it('the same agent can be stricter on one topic and looser on another', () => {
    write(rows('code-chloe', { email_send: { mode: 'off' }, web_access: { mode: 'autonomous_full' } }))
    expect(effectiveRight('code-chloe', 'email_send', { path: file, legacyLevel: legacy(3) }).mode).toBe('off')
    expect(effectiveRight('code-chloe', 'web_access', { path: file }).mode).toBe('autonomous_full')
  })
  it('reports whether a mechanism carries the mode today (ready) without changing the mode', () => {
    write(rows('a', { team: { mode: 'telegram_approval' }, agent_create: { mode: 'telegram_approval' } }))
    expect(effectiveRight('a', 'team', { path: file })).toMatchObject({ mode: 'telegram_approval', ready: false })
    expect(effectiveRight('a', 'agent_create', { path: file })).toMatchObject({ mode: 'telegram_approval', ready: true })
  })
  it('hands the limit of autonomous_limited back, and only then', () => {
    write(rows('a', { web_access: { mode: 'autonomous_limited', limit: { domains: ['example.com'] } }, email_send: { mode: 'autonomous_full', limit: { perDay: 5 } } }))
    expect(effectiveRight('a', 'web_access', { path: file }).limit).toEqual({ domains: ['example.com'] })
    expect(effectiveRight('a', 'email_send', { path: file }).limit).toBeUndefined()
  })
})

describe('effectiveRight: fail closed', () => {
  it('bad JSON, wrong version, wrong shape and an unreadable path all read off', () => {
    const d = { path: file }
    write('{ nem json'); expect(effectiveRight('a', 'agent_create', d)).toMatchObject({ mode: 'off', source: 'fail-closed' })
    write({ version: 2, agents: {} }); expect(effectiveRight('a', 'agent_create', d)).toMatchObject({ mode: 'off', source: 'fail-closed' })
    write({ version: 1 }); expect(effectiveRight('a', 'agent_create', d)).toMatchObject({ mode: 'off', source: 'fail-closed' })
    write('[]'); expect(effectiveRight('a', 'agent_create', d)).toMatchObject({ mode: 'off', source: 'fail-closed' })
    mkdirSync(join(dir, 'konyvtar')); expect(effectiveRight('a', 'agent_create', { path: join(dir, 'konyvtar') })).toMatchObject({ mode: 'off', source: 'fail-closed' })
  })
  it('a row with an unknown, missing or non-string mode reads off, not the default', () => {
    for (const bad of [{ mode: 'root' }, {}, { mode: 3 }, null, 'off']) {
      write(rows('a', { agent_create: bad }))
      expect(effectiveRight('a', 'agent_create', { path: file })).toMatchObject({ mode: 'off', source: 'fail-closed' })
    }
  })
  it('an unknown topic and an invalid agent name read off', () => {
    write(rows('a', {}))
    expect(effectiveRight('a', 'nincs_ilyen', { path: file })).toMatchObject({ mode: 'off', source: 'fail-closed' })
    for (const name of ['', '../etc', 'A', 'a b', 'x'.repeat(65), '__proto__ ']) {
      expect(effectiveRight(name, 'agent_create', { path: file })).toMatchObject({ mode: 'off', source: 'fail-closed' })
    }
    expect(effectiveRight(undefined as unknown as string, 'agent_create', { path: file }).mode).toBe('off')
  })
  it('a prototype-pollution style agent key finds no row', () => {
    write('{"version":1,"agents":{"__proto__":{"rights":{"agent_create":{"mode":"autonomous_full"}}}}}')
    expect(effectiveRight('constructor', 'agent_create', { path: file }).mode).toBe('dashboard_approval')
  })
  it('never throws', () => {
    expect(() => effectiveRight(null as unknown as string, null as unknown as string)).not.toThrow()
  })
})

describe('effectiveRight: symbolic links and duplicate keys (test-tomi 69f9843f review)', () => {
  it('a symbolic link to a valid rights file reads off, not the linked value', () => {
    const real = join(dir, 'real.json'); const link = join(dir, 'link.json')
    writeFileSync(real, JSON.stringify(rows('a', { agent_create: { mode: 'autonomous_full' } })))
    symlinkSync(real, link)
    expect(effectiveRight('a', 'agent_create', { path: real }).mode).toBe('autonomous_full')
    expect(effectiveRight('a', 'agent_create', { path: link })).toMatchObject({ mode: 'off', source: 'fail-closed' })
  })
  it('a dangling symbolic link is damage (off), not "no file" (default)', () => {
    const link = join(dir, 'link.json')
    symlinkSync(join(dir, 'nincs-ilyen.json'), link)
    expect(effectiveRight('a', 'agent_create', { path: link })).toMatchObject({ mode: 'off', source: 'fail-closed' })
  })
  it('a repeated agent key in valid JSON: the LAST one wins (JSON.parse semantics), pinned so a change is visible', () => {
    write('{"version":1,"agents":{"a":{"rights":{"agent_create":{"mode":"off"}}},"a":{"rights":{"agent_create":{"mode":"autonomous_full"}}}}}')
    expect(effectiveRight('a', 'agent_create', { path: file }).mode).toBe('autonomous_full')
  })
  it('the same input with a missing closing brace is bad JSON and reads off', () => {
    write('{"version":1,"agents":{"a":{"rights":{"agent_create":{"mode":"autonomous_full"}}}}')
    expect(effectiveRight('a', 'agent_create', { path: file })).toMatchObject({ mode: 'off', source: 'fail-closed' })
  })
})

describe('code ceiling of a topic member', () => {
  const capped: TopicDef[] = [{
    id: 'agent_create', label: 't', defaultMode: 'dashboard_approval', readyModes: ['off', 'dashboard_approval'],
    members: [{ id: 'agent_create', kind: 'sensitive', codeCeiling: 'dashboard_approval' }],
  }]
  it('lowers a looser row, never raises a stricter one', () => {
    write(rows('a', { agent_create: { mode: 'autonomous_full' } }))
    expect(effectiveRight('a', 'agent_create', { path: file, topics: capped })).toMatchObject({ mode: 'dashboard_approval', ceilingApplied: true })
    write(rows('a', { agent_create: { mode: 'off' } }))
    expect(effectiveRight('a', 'agent_create', { path: file, topics: capped })).toMatchObject({ mode: 'off', ceilingApplied: false })
  })
  it('only the two instruction topics carry the owner\'s ceiling (dashboard approval); no other shipped topic has one', () => {
    for (const t of TOPICS) {
      const capped = t.id === 'instructions_self' || t.id === 'instructions_other'
      for (const m of t.members) expect(m.codeCeiling).toBe(capped ? 'dashboard_approval' : undefined)
    }
  })
  it('a row above the owner\'s ceiling on the instruction topics reads the ceiling, a lower one stays', () => {
    write(rows('a', { instructions_self: { mode: 'autonomous_full' }, instructions_other: { mode: 'telegram_approval' } }))
    expect(effectiveRight('a', 'instructions_self', { path: file })).toMatchObject({ mode: 'dashboard_approval', ceilingApplied: true })
    expect(effectiveRight('a', 'instructions_other', { path: file })).toMatchObject({ mode: 'dashboard_approval', ceilingApplied: true })
    write(rows('a', { instructions_self: { mode: 'off' } }))
    expect(effectiveRight('a', 'instructions_self', { path: file })).toMatchObject({ mode: 'off', ceilingApplied: false })
  })
})

describe('a new agent starts with minimal rights', () => {
  it('minimalRightsRows is every topic off, and reads off through effectiveRight', () => {
    const r = minimalRightsRows()
    expect(Object.keys(r).sort()).toEqual(TOPICS.map((t) => t.id).sort())
    expect(Object.values(r).every((x) => x.mode === 'off')).toBe(true)
    write({ version: 1, agents: { ujagens: { rights: r } } })
    for (const t of TOPICS) expect(effectiveRight('ujagens', t.id, { path: file, legacyLevel: legacy(3) })).toMatchObject({ mode: 'off', source: 'agent' })
  })
})

describe('parseRightsFile', () => {
  it('accepts the documented shape', () => {
    expect(parseRightsFile(JSON.stringify(rows('a', { team: { mode: 'off' } }))).kind).toBe('ok')
  })
  it('rejects structural damage', () => {
    expect(parseRightsFile('x').kind).toBe('broken')
    expect(parseRightsFile('{"version":1,"agents":[]}').kind).toBe('broken')
  })
})
