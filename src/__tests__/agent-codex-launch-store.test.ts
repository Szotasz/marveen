import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexLaunchOverridesPath, readAgentCodexLaunchOverride, readCodexLaunchOverrides, writeAgentCodexLaunchOverride } from '../web/agent-codex-launch-store.js'

let root: string, path: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'codex-launch-store-'))
  path = codexLaunchOverridesPath(root)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('protected Codex launch installation data', () => {
  it('uses the protected filename and defaults only for an absent file or entry', () => {
    expect(path).toBe(join(root, 'agent-codex-launch-overrides.json'))
    expect(readCodexLaunchOverrides(path)).toEqual({})
    expect(readAgentCodexLaunchOverride('constructor', path)).toEqual({})
    writeFileSync(path, '{"a":{"codexBinary":"/opt/cli"}}')
    expect(readAgentCodexLaunchOverride('a', path)).toEqual({ codexBinary: '/opt/cli' })
    expect(readAgentCodexLaunchOverride('b', path)).toEqual({})
  })

  it('atomically creates, updates and resets only one entry, always private and literal', () => {
    const literal = "/opt/space ' ; $(touch NEVER) `touch ALSO_NEVER`"
    writeAgentCodexLaunchOverride('other', '/opt/other', path)
    const old = statSync(path).ino
    writeAgentCodexLaunchOverride('a', literal, path)
    expect(statSync(path).ino).not.toBe(old)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readCodexLaunchOverrides(path)).toEqual({ other: { codexBinary: '/opt/other' }, a: { codexBinary: literal } })
    writeAgentCodexLaunchOverride('a', '/opt/new', path)
    writeAgentCodexLaunchOverride('a', null, path)
    expect(readCodexLaunchOverrides(path)).toEqual({ other: { codexBinary: '/opt/other' } })
    expect(readdirSync(root)).toEqual(['agent-codex-launch-overrides.json'])
  })

  it.each(['{', '[]', 'null', '"x"', '{"a":null}', '{"a":[]}', '{"a":{"codexBinary":null}}',
    '{"a":{"codexBinary":42}}', '{"a":{"codexBinary":"relative"}}', '{"a":{"unknown":true}}',
    Buffer.from([0x7b, 0xff, 0x7d])])('refuses malformed data on read and write: %j', data => {
    writeFileSync(path, data)
    const before = readFileSync(path)
    expect(() => readAgentCodexLaunchOverride('unlisted', path)).toThrow(/Invalid Codex launch overrides/)
    expect(() => writeAgentCodexLaunchOverride('a', null, path)).toThrow(/Invalid Codex launch overrides/)
    expect(readFileSync(path)).toEqual(before)
    expect(readdirSync(root)).toHaveLength(1)
  })

  it('refuses unreadable/special data and links, including dangling links', () => {
    mkdirSync(path)
    expect(() => readCodexLaunchOverrides(path)).toThrow(/Invalid Codex launch overrides/)
    rmSync(path, { recursive: true })
    const target = join(root, 'target')
    symlinkSync(target, path)
    expect(() => readCodexLaunchOverrides(path)).toThrow(/Cannot read Codex launch overrides/)
    writeFileSync(target, '{}')
    expect(() => writeAgentCodexLaunchOverride('a', '/opt/cli', path)).toThrow(/Cannot read Codex launch overrides/)
    expect(readFileSync(target, 'utf8')).toBe('{}')
  })

  it('rejects invalid updates without changing valid entries', () => {
    writeAgentCodexLaunchOverride('a', '/opt/cli', path)
    const before = readFileSync(path)
    expect(() => writeAgentCodexLaunchOverride('a', 'relative', path)).toThrow(/codexBinary/)
    expect(readFileSync(path)).toEqual(before)
  })
})
