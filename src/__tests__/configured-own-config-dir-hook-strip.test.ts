// HOOKSTRIPOWNDIR1206: an agent whose agent-config.json sets claudeConfigDir to its OWN isolated dir
// (agents/<name>/.claude-config) never reaches provisionIsolatedConfigDir: the launcher treats every
// configured dir as operator-owned and skips the auto-isolation branches. So the #1305 hook strip and the
// ENVRELAXGATE1104 disableAllHooks drop never ran on it, and a settings.json written before #1305 kept the
// old user-global hooks: every gate fired twice (measured 2026-12-06 on dipike, a custom-provider agent
// with claudeConfigDir = agents/dipike/.claude-config: 7 hooks double-registered per hook-scope-audit.py).
//
// Pinned here:
//   - the launcher's configured-dir path strips hooks and disableAllHooks from the agent's own dir,
//     keeps every other key, and keeps the file mode;
//   - a configured dir that is NOT the agent's own isolated dir (an operator login dir) is never touched;
//   - the strip is wired into startAgentProcess right after the configured dir is resolved.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, statSync, chmodSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripHookKeysFromOwnConfigDir } from '../web/agent-process.js'
import { PROJECT_ROOT } from '../config.js'

const PROBE = 'hookstripowndir-probe'
const probeDir = join(PROJECT_ROOT, 'agents', PROBE)
const ownCfg = join(probeDir, '.claude-config')
const ownSettings = join(ownCfg, 'settings.json')

const HOOKS = {
  UserPromptSubmit: [
    { hooks: [{ type: 'command', command: 'python3 /abs/scripts/hooks/provenance-gate.py' }] },
  ],
}
const OLD_SETTINGS = {
  hooks: HOOKS,
  disableAllHooks: true,
  model: 'deepseek/some-model',
  statusLine: { type: 'command', command: 'echo own' },
}

let scratch: string

function read(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
}

beforeEach(() => {
  if (existsSync(join(probeDir, 'HANDOFF.md'))) {
    throw new Error(`refusing: agents/${PROBE} looks like a live agent`)
  }
  rmSync(probeDir, { recursive: true, force: true })
  mkdirSync(ownCfg, { recursive: true })
  writeFileSync(ownSettings, JSON.stringify(OLD_SETTINGS))
  scratch = mkdtempSync(join(tmpdir(), 'hookstripowndir-'))
})

afterEach(() => {
  rmSync(probeDir, { recursive: true, force: true })
  rmSync(scratch, { recursive: true, force: true })
})

describe('HOOKSTRIPOWNDIR1206: configured own config dir loses hooks and disableAllHooks', () => {
  it('strips both keys from the agent\'s own dir and keeps every other key', () => {
    expect(stripHookKeysFromOwnConfigDir(PROBE, ownCfg)).toBe(true)
    const s = read(ownSettings)
    expect('hooks' in s).toBe(false)
    expect('disableAllHooks' in s).toBe(false)
    expect(s.model).toBe(OLD_SETTINGS.model)
    expect(s.statusLine).toEqual(OLD_SETTINGS.statusLine)
  })

  it('keeps the file mode (0600 stays 0600)', () => {
    chmodSync(ownSettings, 0o600)
    stripHookKeysFromOwnConfigDir(PROBE, ownCfg)
    expect(statSync(ownSettings).mode & 0o777).toBe(0o600)
  })

  it('matches the own dir through a trailing slash and through a symlink', () => {
    expect(stripHookKeysFromOwnConfigDir(PROBE, ownCfg + '/')).toBe(true)
    writeFileSync(ownSettings, JSON.stringify(OLD_SETTINGS))
    const link = join(scratch, 'link-to-own')
    symlinkSync(ownCfg, link)
    expect(stripHookKeysFromOwnConfigDir(PROBE, link)).toBe(true)
    expect('hooks' in read(ownSettings)).toBe(false)
  })

  it('is a no-op (no rewrite) when the own settings carry neither key', () => {
    writeFileSync(ownSettings, JSON.stringify({ model: 'x' }))
    expect(stripHookKeysFromOwnConfigDir(PROBE, ownCfg)).toBe(false)
    expect(read(ownSettings)).toEqual({ model: 'x' })
  })

  it('never touches a configured dir that is not the agent\'s own isolated dir', () => {
    const operatorDir = join(scratch, '.claude-work')
    mkdirSync(operatorDir, { recursive: true })
    const operatorSettings = join(operatorDir, 'settings.json')
    writeFileSync(operatorSettings, JSON.stringify(OLD_SETTINGS))
    expect(stripHookKeysFromOwnConfigDir(PROBE, operatorDir)).toBe(false)
    expect(read(operatorSettings)).toEqual(OLD_SETTINGS)
    // Another agent's isolated dir is not "own" either.
    expect(stripHookKeysFromOwnConfigDir('some-other-agent', ownCfg)).toBe(false)
    expect(read(ownSettings)).toEqual(OLD_SETTINGS)
  })

  it('leaves an unparseable or non-object settings.json alone', () => {
    writeFileSync(ownSettings, '{ not json')
    expect(stripHookKeysFromOwnConfigDir(PROBE, ownCfg)).toBe(false)
    expect(readFileSync(ownSettings, 'utf-8')).toBe('{ not json')
    writeFileSync(ownSettings, '[1,2]')
    expect(stripHookKeysFromOwnConfigDir(PROBE, ownCfg)).toBe(false)
    expect(readFileSync(ownSettings, 'utf-8')).toBe('[1,2]')
  })
})

describe('HOOKSTRIPOWNDIR1206: wired into the launcher', () => {
  it('startAgentProcess strips the configured dir right after resolving it', () => {
    const src = readFileSync(join(__dirname, '../web/agent-process.ts'), 'utf8')
    const resolved = src.indexOf('const configuredConfigDir = claudeConfigDir !== null')
    expect(resolved).toBeGreaterThan(-1)
    const call = src.indexOf('stripHookKeysFromOwnConfigDir(name, claudeConfigDir)', resolved)
    expect(call).toBeGreaterThan(resolved)
    // Before the auto-isolation branches can replace claudeConfigDir (the plan-token branch is the first).
    const planBranch = src.indexOf('if (planResolution.tokenSecretId)', resolved)
    expect(planBranch).toBeGreaterThan(-1)
    expect(call).toBeLessThan(planBranch)
  })
})
