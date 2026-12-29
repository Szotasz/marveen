import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { agentCanReadApiHelperReference } from '../web/api-helper-reference-access.js'
import { apiHelperLaunchContext } from './helpers/api-helper-launch-context.js'

// Command text and scripts are fixture data only; eligibility must never run hooks.
const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'api-helper-narrowing-')))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
const project = join(root, 'project')
const reference = join(project, 'docs', 'reference', 'api-helper-reference.md')
fs.mkdirSync(dirname(reference), { recursive: true })
fs.writeFileSync(reference, 'Complete recipe')

const launch = apiHelperLaunchContext(project)
const can = (settings: Record<string, unknown>, disallowedTools: string[] = []) =>
  agentCanReadApiHelperReference(reference, null, { ...launch, disallowedTools, policySettings: [settings] })
const hookEntry = (event: string, matcher: unknown, hooks: unknown[] = [{ type: 'command', command: 'exit 2' }]) =>
  ({ hooks: { [event]: [{ matcher, hooks }] } })

// N2 fixtures
const script = join(root, 'owner-scripts', 'read-logger.sh')
fs.mkdirSync(dirname(script), { recursive: true })
const writeScript = (text: string) => {
  fs.writeFileSync(script, text)
  return createHash('sha256').update(text).digest('hex')
}
const allowlistPath = join(project, 'store', 'api-helper-hook-allowlist.json')
fs.mkdirSync(dirname(allowlistPath), { recursive: true })
const writeAllowlist = (value: unknown) => fs.writeFileSync(allowlistPath, JSON.stringify(value))
const attestedEntry = (hooks: unknown[] = [{ type: 'command', command: 'node owner-read-hook.js' }], event: string = 'PreToolUse') =>
  hookEntry(event, 'Read', hooks)

// N3 fixtures
const pluginsDir = join(launch.configDir, 'plugins')
const cache = join(pluginsDir, 'cache')
const installDir = join(cache, 'm', 'plugins', 'p', '1.0.0')
const registryPath = join(pluginsDir, 'installed_plugins.json')
const install = (extraSetup: (dir: string) => void = () => {}) => {
  fs.rmSync(pluginsDir, { recursive: true, force: true })
  fs.mkdirSync(installDir, { recursive: true })
  extraSetup(installDir)
}
const writeManifest = (dir: string, text: string) => {
  fs.mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
  fs.writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), text)
}
const record = (installPath: string | undefined = installDir) => (installPath === undefined ? {} : { installPath })
const writeRegistry = (key: string, records: unknown[]) => fs.writeFileSync(registryPath, JSON.stringify({ version: 2, plugins: { [key]: records } }))
const pluginSettings = { enabledPlugins: { 'p@m': true } }
const marketEntry = join(pluginsDir, 'marketplaces', 'm', '.claude-plugin', 'marketplace.json')
const knownPath = join(pluginsDir, 'known_marketplaces.json')
/** The complete N3 fixture: marketplace manifest and its known location (F4, F5). */
const writeMarketplace = (plugins: unknown[] = [{ name: 'p' }]) => {
  fs.mkdirSync(dirname(marketEntry), { recursive: true })
  fs.writeFileSync(marketEntry, JSON.stringify({ name: 'm', plugins }))
  fs.writeFileSync(knownPath, JSON.stringify({ m: { installLocation: join(pluginsDir, 'marketplaces', 'm') } }))
}
// install + complete N3 fixture; `canPlugin` expects an exact boolean.
const canPlugin = () => can(pluginSettings)

describe('N1 hook matcher cannot match Read', () => {
  for (const event of ['PreToolUse', 'PermissionRequest']) {
    it.each(['Write|Edit|Bash', 'mcp__.*', '^Bash$', 'W[a-z]+', '(Edit|Bash)'])(`${event} matcher %s is unrelated`, matcher => {
      expect(can(hookEntry(event, matcher))).toBe(true)
    })
    it.each(['R.*', 'read', 'Rea', '^Re', '*', '', '(', '[A-Z]ead'])(`${event} matcher %s may match Read`, matcher => {
      expect(can(hookEntry(event, matcher))).toBe(false)
    })
    it(`${event} missing or non-string matcher may match Read`, () => {
      expect(can({ hooks: { [event]: [{ hooks: [{ type: 'command', command: 'exit 2' }] }] } })).toBe(false)
      expect(can(hookEntry(event, 123))).toBe(false)
    })
  }
})

describe('N2 owner-attested hooks', () => {
  const command = 'node owner-read-hook.js'
  const okHooks = [{ type: 'command', command, timeout: 30 }]
  const attest = () => writeAllowlist({ version: 1, hooks: [{ command, script, sha256: writeScript('#!/bin/sh\nexit 0\n') }] })
  const cases: [string, () => void][] = [
    ['script content changed by one byte', () => { attest(); writeScript('#!/bin/sh\nexit 1\n') }],
    ['command differing by one character', () => { attest(); writeAllowlist({ version: 1, hooks: [{ command: `${command}x`, script, sha256: createHash('sha256').update('#!/bin/sh\nexit 0\n').digest('hex') }] }) }],
    ['allowlist version 2', () => writeAllowlist({ version: 2, hooks: [{ command, script, sha256: writeScript('a') }] })],
    ['allowlist unknown key', () => writeAllowlist({ version: 1, hooks: [], owner: 'x' })],
    // The relative form resolves to the real script from the test's cwd, so only the absoluteness check refuses it.
    ['allowlist relative script', () => writeAllowlist({ version: 1, hooks: [{ command, script: relative(process.cwd(), script), sha256: writeScript('a') }] })],
    ['allowlist bad hex', () => writeAllowlist({ version: 1, hooks: [{ command, script, sha256: 'A'.repeat(64) }] })],
    ['allowlist is not an object', () => fs.writeFileSync(allowlistPath, '[]')],
    ['no allowlist file', () => fs.rmSync(allowlistPath, { force: true })],
  ]
  for (const event of ['PreToolUse', 'PermissionRequest']) {
    it(`${event}: allowlisted exact command with matching sha256`, () => {
      attest()
      expect(can(hookEntry(event, 'Read', okHooks))).toBe(true)
      expect(can(attestedEntry(okHooks, event))).toBe(true)
      // Not cached: the script is hashed again at every check.
      writeScript('#!/bin/sh\nexit 1\n')
      expect(can(attestedEntry(okHooks, event))).toBe(false)
      // Twin: only the script content is restored.
      attest()
      expect(can(attestedEntry(okHooks, event))).toBe(true)
    })
    it.each(cases)(`${event}: %s keeps fallback`, (_label, setup) => {
      setup()
      // The attested command on this event: only the broken allowlist from setup() decides (F10).
      expect(can(hookEntry(event, 'Read', okHooks))).toBe(false)
    })

    it(`${event}: extra key on the hook item keeps fallback`, () => {
      attest()
      expect(can(attestedEntry([{ type: 'command', command }], event))).toBe(true)
      expect(can(attestedEntry([{ type: 'command', command, timeout: 30 }], event))).toBe(true)
      expect(can(attestedEntry([{ type: 'command', command, statusMessage: 'x' }], event))).toBe(false)
      expect(can(attestedEntry([{ type: 'command', command, timeout: '30' }], event))).toBe(false)
      // Twin: the extra key removed, the timeout back to a number.
      attest()
      expect(can(attestedEntry([{ type: 'command', command, timeout: 30 }], event))).toBe(true)
    })
  }
  it('a fail-closed gate says onFailure "block"; nothing else is accepted there', () => {
    attest()
    expect(can(attestedEntry([{ type: 'command', command, timeout: 10, onFailure: 'block' }]))).toBe(true)
    for (const onFailure of ['allow', '', null, true, ['block']]) {
      expect(can(attestedEntry([{ type: 'command', command, timeout: 10, onFailure }])), JSON.stringify(onFailure)).toBe(false)
    }
    // The accepted value opens nothing for a key nobody has judged.
    expect(can(attestedEntry([{ type: 'command', command, timeout: 10, onFailure: 'block', async: true }]))).toBe(false)
  })
  it('the hooks this repository ships can be attested, and each of the Read ones has to be', () => {
    const repo = process.cwd()
    const { hooks } = JSON.parse(fs.readFileSync(join(repo, '.claude', 'settings.json'), 'utf8')) as { hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]> }
    const shipped = { hooks: { PreToolUse: hooks.PreToolUse, ...(hooks.PermissionRequest ? { PermissionRequest: hooks.PermissionRequest } : {}) } }
    const rows = [hooks.PreToolUse, hooks.PermissionRequest ?? []].flat()
      .filter(e => e.matcher === undefined || e.matcher === '' || e.matcher === '*' || new RegExp(e.matcher, 'i').test('Read'))
      .flatMap(e => e.hooks.map(h => h.command))
      .flatMap(c => [...new Set([...c.matchAll(/\$CLAUDE_PROJECT_DIR\/(scripts\/[\w./-]+\.(?:sh|py|mjs))/g)].map(m => m[1]))]
        .map(p => ({ command: c, script: join(repo, p), sha256: createHash('sha256').update(fs.readFileSync(join(repo, p))).digest('hex') })))
    expect(rows.length).toBeGreaterThan(1)
    writeAllowlist({ version: 1, hooks: rows })
    expect(can(shipped)).toBe(true)
    for (const command of new Set(rows.map(r => r.command))) {
      writeAllowlist({ version: 1, hooks: rows.filter(r => r.command !== command) })
      expect(can(shipped), command.slice(0, 80)).toBe(false)
    }
  })
  it('other hook shapes are not attested', () => {
    attest()
    for (const hooks of [[], [{ type: 'prompt', prompt: 'x' }], [null], 'exit 2', [{ type: 'command', command }, { type: 'command', command: 'exit 2' }]]) {
      expect(can(attestedEntry(hooks as unknown[])), JSON.stringify(hooks)).toBe(false)
    }
    expect(can(hookEntry('PreToolUse', 'Read', okHooks))).toBe(true)
  })
})

describe('N3 enabled plugins that ship no hooks', () => {
  it('accepts a registered plugin without hooks, with or without a manifest', () => {
    install()
    writeMarketplace()
    writeRegistry('p@m', [record()])
    expect(can(pluginSettings)).toBe(true)
    fs.mkdirSync(join(installDir, '.claude-plugin'), { recursive: true })
    fs.writeFileSync(join(installDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'p' }))
    expect(can(pluginSettings)).toBe(true)
    fs.writeFileSync(join(installDir, '.claude-plugin', 'plugin.json'), '{')
    expect(can(pluginSettings)).toBe(false)
  })
  it('keeps a hooks dir, a null hooks manifest, a second record with hooks, a missing key and an absent registry disqualifying', () => {
    // The complete fixture each time, so only the hooks dir or the hooks key decides.
    install(dir => fs.mkdirSync(join(dir, 'hooks')))
    writeMarketplace()
    writeRegistry('p@m', [record()])
    expect(can(pluginSettings)).toBe(false)
    install(dir => writeManifest(dir, '{"hooks":null}'))
    writeMarketplace()
    writeRegistry('p@m', [record()])
    expect(can(pluginSettings)).toBe(false)
    install()
    writeMarketplace()
    fs.rmSync(registryPath, { force: true })
    expect(can(pluginSettings)).toBe(false)
  })
  it('checks every install record', () => {
    install()
    const second = join(cache, 'm', 'plugins', 'p', '2.0.0')
    fs.mkdirSync(second)
    writeMarketplace()
    writeRegistry('p@m', [record(), record(second)])
    expect(can(pluginSettings)).toBe(true)
    fs.mkdirSync(join(second, 'hooks'))
    expect(can(pluginSettings)).toBe(false)
    writeRegistry('p@m', [record(), record(second), { installPath: 3 }])
    expect(can(pluginSettings)).toBe(false)
  })
  it('rejects install paths outside plugins/cache, directly or through a symlink', () => {
    const outside = join(root, 'outside-plugin')
    fs.mkdirSync(outside, { recursive: true })
    install()
    writeMarketplace()
    writeRegistry('p@m', [record(outside)])
    expect(can(pluginSettings)).toBe(false)
    const link = join(cache, 'm', 'linked')
    fs.symlinkSync(outside, link, 'dir')
    writeRegistry('p@m', [record(link)])
    expect(can(pluginSettings)).toBe(false)
  })
  it('rejects a marketplace entry declaring hooks', () => {
    install()
    writeMarketplace()
    writeRegistry('p@m', [record()])
    expect(can(pluginSettings)).toBe(true)
    fs.writeFileSync(marketEntry, JSON.stringify({ name: 'm', plugins: [{ name: 'other', hooks: './x.json' }] }))
    expect(can(pluginSettings)).toBe(true)
    fs.writeFileSync(marketEntry, JSON.stringify({ name: 'm', plugins: [{ name: 'p', hooks: './hooks.json' }] }))
    expect(can(pluginSettings)).toBe(false)
  })
  it('rejects malformed registries and still ignores false', () => {
    install()
    writeMarketplace()
    fs.writeFileSync(registryPath, '{')
    expect(can(pluginSettings)).toBe(false)
    fs.writeFileSync(registryPath, JSON.stringify({ version: 1, plugins: { 'p@m': [record()] } }))
    expect(can(pluginSettings)).toBe(false)
    fs.writeFileSync(registryPath, JSON.stringify({ version: 2, plugins: { 'p@m': [] } }))
    expect(can(pluginSettings)).toBe(false)
    expect(can({ enabledPlugins: { 'p@m': false } })).toBe(true)
  })
})

describe('N4 Read pattern whose last segment cannot match', () => {
  it.each(['Read(.env)', 'Read(secret*)', 'Read(**/x)', 'Read(id_rsa)', 'Read(ENV)', 'Read(.env/)'])('rule %s cannot match', rule => {
    expect(can({ permissions: { deny: [rule] } })).toBe(true)
    expect(can({}, [rule])).toBe(true)
  })
  it.each(['Read(*.md)', 'Read(API-HELPER*)', 'Read(reference)', 'Read(Docs)', 'Read(a/**)', 'Read(x?y)'])('rule %s may match', rule => {
    expect(can({ permissions: { deny: [rule] } })).toBe(false)
    expect(can({}, [rule])).toBe(false)
  })
  it('matches a directory named only through the real path of a symlinked reference', () => {
    const realDir = join(root, 'real-reference-dir')
    fs.mkdirSync(realDir, { recursive: true })
    fs.writeFileSync(join(realDir, 'api-helper-reference.md'), 'Complete recipe')
    const link = join(project, 'linked-reference.md')
    fs.symlinkSync(join(realDir, 'api-helper-reference.md'), link)
    expect(agentCanReadApiHelperReference(link, null, launch)).toBe(true)
    expect(agentCanReadApiHelperReference(link, null, { ...launch, disallowedTools: ['Read(real-reference-dir)'] })).toBe(false)
    expect(agentCanReadApiHelperReference(link, null, { ...launch, disallowedTools: ['Read(REAL-REFERENCE-DIR)'] })).toBe(false)
    expect(agentCanReadApiHelperReference(link, null, { ...launch, disallowedTools: ['Read(.env)'] })).toBe(true)
  })
  it('matches a directory named only through the logical path of a symlinked parent', () => {
    const physical = join(root, 'physical-only-dir')
    fs.mkdirSync(physical, { recursive: true })
    fs.writeFileSync(join(physical, 'api-helper-reference.md'), 'Complete recipe')
    const logical = join(project, 'logical-only-dir')
    fs.symlinkSync(physical, logical)
    const target = join(logical, 'api-helper-reference.md')
    expect(agentCanReadApiHelperReference(target, null, launch)).toBe(true)
    expect(agentCanReadApiHelperReference(target, null, { ...launch, disallowedTools: ['Read(logical-only-dir)'] })).toBe(false)
    expect(agentCanReadApiHelperReference(target, null, { ...launch, disallowedTools: ['Read(physical-only-dir)'] })).toBe(false)
  })
})

describe('N5 MCP rules never name Read', () => {
  it.each(['mcp__my-server__tool', 'mcp__my-server', 'mcp__srv__*', 'mcp__my-server__*'])('rule %s is unrelated', rule => {
    expect(can({ permissions: { deny: [rule], ask: [rule] } })).toBe(true)
    expect(can({}, [rule])).toBe(true)
  })
  it('rule Read keeps fallback', () => {
    expect(can({ permissions: { deny: ['Read'] } })).toBe(false)
    expect(can({}, ['Read'])).toBe(false)
  })
})

describe('combined', () => {
  const command = 'node owner-read-hook.js'
  const setup = () => {
    install(dir => writeManifest(dir, '{"name":"p"}'))
    writeMarketplace()
    writeRegistry('p@m', [record()])
    writeAllowlist({ version: 1, hooks: [{ command, script, sha256: writeScript('#!/bin/sh\nexit 0\n') }] })
  }
  const settings = {
    enabledPlugins: { 'p@m': true, 'off@m': false },
    hooks: {
      PreToolUse: [{ matcher: 'Write|Edit|Bash', hooks: [{ type: 'command', command: 'exit 2' }] }, { matcher: 'Read', hooks: [{ type: 'command', command }] }],
      PermissionRequest: [{ matcher: 'mcp__.*', hooks: [{ type: 'command', command: 'exit 2' }] }],
    },
    permissions: { deny: ['Read(.env)', 'Read(id_rsa)', 'mcp__my-server__tool'], ask: ['mcp__srv__*'] },
  }
  it('N1+N2+N3+N4+N5 inputs together stay eligible', () => {
    setup()
    expect(can(settings, ['Read(secret*)', 'mcp__my-server'])).toBe(true)
  })
  it('one plugin gaining a hooks dir keeps fallback', () => {
    setup()
    expect(can(settings)).toBe(true)
    fs.mkdirSync(join(installDir, 'hooks'))
    expect(can(settings)).toBe(false)
  })
})

describe('review fixes: each false case answered true before the fix', () => {
  const enabled = (value: unknown) => ({ enabledPlugins: { 'p@m': value } })
  const ready = () => { install(); writeMarketplace(); writeRegistry('p@m', [record()]) }
  beforeEach(() => ready())

  describe('F1 enabledPlugins values', () => {
    it.each([null, 'yes', 1, {}])('value %j is neither false nor true', value => {
      expect(can(enabled(value))).toBe(false)
      expect(can(enabled(true))).toBe(true)
    })
    it('value true with a hookless fully registered plugin', () => {
      expect(can(enabled(true))).toBe(true)
    })
  })

  describe('F2 plugin key shape', () => {
    it.each(['a@b@m', '@m', 'p@', '.@m', 'p@..', 'p/x@m'])('key %s', key => {
      writeRegistry(key, [record()])
      expect(can({ enabledPlugins: { [key]: true } })).toBe(false)
    })
  })

  describe('F3 installPath must be absolute', () => {
    it('relative path resolving into plugins/cache', () => {
      const rel = relative(launch.configDir, installDir)
      expect(rel.startsWith('..')).toBe(false)
      writeRegistry('p@m', [record(rel)])
      expect(canPlugin()).toBe(false)
      writeRegistry('p@m', [record()])
      expect(canPlugin()).toBe(true)
    })
  })

  describe('F4 marketplace manifest', () => {
    it('missing', () => {
      expect(canPlugin()).toBe(true)
      fs.rmSync(marketEntry, { force: true })
      expect(canPlugin()).toBe(false)
      writeMarketplace()
      expect(canPlugin()).toBe(true)
    })
    it.each<unknown>([null, 'x', { name: 1 }])('plugins [%j]', plugins => {
      writeMarketplace([plugins])
      expect(canPlugin()).toBe(false)
      writeMarketplace()
      expect(canPlugin()).toBe(true)
    })
    it('plugins [{ name: other }]', () => {
      writeMarketplace([{ name: 'other' }])
      expect(canPlugin()).toBe(true)
    })
  })

  describe('F5 marketplace location', () => {
    it('known_marketplaces.json missing', () => {
      fs.rmSync(knownPath, { force: true })
      expect(canPlugin()).toBe(false)
    })
    it('no entry for the marketplace', () => {
      fs.writeFileSync(knownPath, JSON.stringify({ other: { installLocation: join(pluginsDir, 'marketplaces', 'm') } }))
      expect(canPlugin()).toBe(false)
    })
    it('installLocation is another directory with a clean marketplace.json', () => {
      const elsewhere = join(root, 'elsewhere')
      fs.mkdirSync(join(elsewhere, '.claude-plugin'), { recursive: true })
      fs.writeFileSync(join(elsewhere, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'm', plugins: [{ name: 'p' }] }))
      fs.writeFileSync(knownPath, JSON.stringify({ m: { installLocation: elsewhere } }))
      expect(canPlugin()).toBe(false)
      writeMarketplace()
      expect(canPlugin()).toBe(true)
    })
    it('installLocation is plugins/marketplaces/<m>', () => {
      writeMarketplace()
      expect(canPlugin()).toBe(true)
    })
    it('G2 installLocation must be absolute, even when it resolves to the marketplace dir from the cwd', () => {
      const absolute = join(pluginsDir, 'marketplaces', 'm')
      const rel = relative(process.cwd(), absolute)
      expect(isAbsolute(rel)).toBe(false)
      expect(fs.realpathSync(rel)).toBe(fs.realpathSync(absolute))
      writeMarketplace()
      fs.writeFileSync(knownPath, JSON.stringify({ m: { installLocation: rel } }))
      expect(canPlugin()).toBe(false)
      fs.writeFileSync(knownPath, JSON.stringify({ m: { installLocation: absolute } }))
      expect(canPlugin()).toBe(true)
    })
  })

  describe('F6 extraKnownMarketplaces', () => {
    const extra = (value: unknown) => can({ ...pluginSettings, extraKnownMarketplaces: value })
    const git = { m: { source: { source: 'git', url: 'https://example.invalid/o/r.git' } } }
    it('directory source', () => {
      expect(extra({ m: { source: { source: 'directory', path: '/x' } } })).toBe(false)
      expect(extra(git)).toBe(true)
    })
    it('github source answers like no key', () => {
      expect(can(pluginSettings)).toBe(true)
      expect(extra({ m: { source: { source: 'github', repo: 'o/r' } } })).toBe(true)
    })
    it('git source qualifies', () => {
      expect(can(pluginSettings)).toBe(true)
      expect(extra(git)).toBe(true)
    })
    it('entry source without `source`', () => {
      expect(extra({ m: { source: { url: 'https://example.invalid/o/r.git' } } })).toBe(false)
      expect(extra(git)).toBe(true)
    })
    it('entry source is the string "github"', () => {
      expect(extra({ m: { source: 'github' } })).toBe(false)
      expect(extra({ m: { source: { source: 'github', repo: 'o/r' } } })).toBe(true)
    })
    it('array and null entry', () => {
      expect(extra([])).toBe(false)
      expect(extra({ m: null })).toBe(false)
      expect(extra(git)).toBe(true)
    })
  })

  describe('F7 Read rule last segment whitelist', () => {
    it.each(['Read(~)', 'Read(~/)', 'Read(.)', 'Read(./)', 'Read(..)', 'Read(../)', 'Read(docs/.)', 'Read(*.md )', 'Read(@(a|b))'])('rule %s may match', rule => {
      expect(can({ permissions: { deny: [rule] } })).toBe(false)
      expect(can({}, [rule])).toBe(false)
    })
  })

  describe('F8 duplicate allowlist commands', () => {
    const command = 'node owner-read-hook.js'
    const hash = (text: string) => createHash('sha256').update(text).digest('hex')
    for (const event of ['PreToolUse', 'PermissionRequest']) {
      const entry = () => can(hookEntry(event, 'Read', [{ type: 'command', command }]))
      it(`${event}: one correct and one stale row`, () => {
        const good = hash('#!/bin/sh\nexit 0\n')
        writeAllowlist({ version: 1, hooks: [{ command, script, sha256: good }, { command, script, sha256: hash('stale') }] })
        fs.writeFileSync(script, '#!/bin/sh\nexit 0\n')
        expect(entry()).toBe(false)
        // Twin: only the stale row's hash is corrected.
        writeAllowlist({ version: 1, hooks: [{ command, script, sha256: good }, { command, script, sha256: good }] })
        expect(entry()).toBe(true)
      })
      it(`${event}: two rows with the same command, both correct (two different scripts)`, () => {
        const second = join(root, 'owner-scripts', 'read-logger-2.sh')
        fs.writeFileSync(script, '#!/bin/sh\nexit 0\n')
        fs.writeFileSync(second, '#!/bin/sh\nexit 1\n')
        writeAllowlist({ version: 1, hooks: [{ command, script, sha256: hash('#!/bin/sh\nexit 0\n') }, { command, script: second, sha256: hash('#!/bin/sh\nexit 1\n') }] })
        expect(entry()).toBe(true)
      })
    }
  })

  describe('F9 hook matcher whitespace and backslash', () => {
    it.each([' Write', 'Write ', 'W\\w+'])('matcher %j with an unattested hook may match Read', matcher => {
      fs.rmSync(allowlistPath, { force: true })
      expect(can(hookEntry('PreToolUse', matcher))).toBe(false)
      expect(can(hookEntry('PermissionRequest', matcher))).toBe(false)
      // Twin: the whitespace removed / the backslash dropped; still no allowlist.
      const twin = matcher.trim().replace('\\', '')
      expect(can(hookEntry('PreToolUse', twin))).toBe(true)
      expect(can(hookEntry('PermissionRequest', twin))).toBe(true)
    })
    it('matcher Write is unchanged', () => {
      for (const event of ['PreToolUse', 'PermissionRequest']) expect(can(hookEntry(event, 'Write'))).toBe(true)
    })
  })

  describe('G1 Read rules the last-segment check must not narrow', () => {
    it.each(['!docs/never-match', '!**/secret', '{a,b}/never-match', '[ab]/never-match', 'a?/never-match'])('rule Read(%s) may match', pattern => {
      expect(can({ permissions: { deny: [`Read(${pattern})`], ask: [`Read(${pattern})`] } })).toBe(false)
      expect(can({}, [`Read(${pattern})`])).toBe(false)
      // Twin: the negation / extglob / class / wildcard removed.
      expect(can({ permissions: { deny: ['Read(docs/never-match)'], ask: ['Read(docs/never-match)'] } })).toBe(true)
      expect(can({}, ['Read(docs/never-match)'])).toBe(true)
    })
  })

  describe('G5 whole-pattern Read rules with extglob or compound parentheses keep the fallback', () => {
    const rules = (pattern: string) => {
      const rule = `Read(${pattern})`
      return { deny: can({ permissions: { deny: [rule] } }), ask: can({ permissions: { ask: [rule] } }), disallowed: can({}, [rule]) }
    }
    it.each(['@(docs|reference)/never-match', '+(docs|reference)/never-match', '*(docs|reference)/never-match'])('rule Read(%s) may match', pattern => {
      expect(rules(pattern)).toEqual({ deny: false, ask: false, disallowed: false })
    })
    it.each([
      // Parentheses that are not a well-formed group; the globber's reading is not predicted.
      '(docs/never-match', 'docs)/never-match', 'docs/reference)/never-match', 'docs(|reference)/never-match',
      'docs(|)/never-match', 'docs/reference))/never-match', '(docs/reference/never-match)',
      // Extglob openers that are not closed groups.
      'docs@(/never-match', 'docs+(reference/never-match',
    ])('malformed rule Read(%s) may match', pattern => {
      expect(rules(pattern)).toEqual({ deny: false, ask: false, disallowed: false })
    })
    it('positive control: the ordinary literal nonmatch still narrows', () => {
      expect(rules('docs/never-match')).toEqual({ deny: true, ask: true, disallowed: true })
      expect(rules('docs/reference/never-match')).toEqual({ deny: true, ask: true, disallowed: true })
      expect(rules('@docs/never-match')).toEqual({ deny: true, ask: true, disallowed: true })
      expect(rules('+docs/never-match')).toEqual({ deny: true, ask: true, disallowed: true })
    })
    it('positive control: literal rules that do name a component of the path still withhold', () => {
      expect(rules('docs/reference')).toEqual({ deny: false, ask: false, disallowed: false })
    })
  })

  describe('G3 attested script must be a regular file', () => {
    const command = 'node owner-read-hook.js'
    const text = '#!/bin/sh\nexit 0\n'
    const hash = createHash('sha256').update(text).digest('hex')
    const attest = () => writeAllowlist({ version: 1, hooks: [{ command, script, sha256: hash }] })
    const entry = (event: string) => can(hookEntry(event, 'Read', [{ type: 'command', command }]))
    let hasMkfifo = true
    try {
      const probe = join(root, 'mkfifo-probe')
      execFileSync('mkfifo', [probe], { stdio: 'ignore' })
      fs.rmSync(probe, { force: true })
    } catch { hasMkfifo = false }
    it.skipIf(!hasMkfifo)('a FIFO at the allowlisted script path withholds without hanging', () => {
      try {
        fs.writeFileSync(script, text)
        attest()
        for (const event of ['PreToolUse', 'PermissionRequest']) expect(entry(event)).toBe(true)
        fs.rmSync(script)
        execFileSync('mkfifo', [script], { stdio: 'ignore' })
        for (const event of ['PreToolUse', 'PermissionRequest']) expect(entry(event)).toBe(false)
        const emptyHash = createHash('sha256').update('').digest('hex')
        writeAllowlist({ version: 1, hooks: [{ command, script, sha256: emptyHash }] })
        for (const event of ['PreToolUse', 'PermissionRequest']) expect(entry(event)).toBe(false)
        fs.rmSync(script)
        fs.writeFileSync(script, '')
        for (const event of ['PreToolUse', 'PermissionRequest']) expect(entry(event)).toBe(true)
        attest()
        // Twin: the regular file with the right hash is put back.
        fs.rmSync(script)
        fs.writeFileSync(script, text)
        for (const event of ['PreToolUse', 'PermissionRequest']) expect(entry(event)).toBe(true)
      } finally {
        fs.rmSync(script, { force: true })
        fs.writeFileSync(script, text)
      }
    })
  })

  describe('G4 further paired cases', () => {
    const command = 'node owner-read-hook.js'
    const goodHash = createHash('sha256').update('#!/bin/sh\nexit 0\n').digest('hex')

    describe('allowlist unknown keys', () => {
      const row = { command, script, sha256: goodHash }
      const entry = () => can(hookEntry('PreToolUse', 'Read', [{ type: 'command', command }]))
      // Each case writes the regular script its row hashes, so it passes alone and in either order.
      it('unknown top-level key', () => {
        writeScript('#!/bin/sh\nexit 0\n')
        writeAllowlist({ version: 1, hooks: [row], owner: 'x' })
        expect(entry()).toBe(false)
        writeAllowlist({ version: 1, hooks: [row] })
        expect(entry()).toBe(true)
      })
      it('unknown row key', () => {
        writeScript('#!/bin/sh\nexit 0\n')
        writeAllowlist({ version: 1, hooks: [{ ...row, note: 'x' }] })
        expect(entry()).toBe(false)
        writeAllowlist({ version: 1, hooks: [row] })
        expect(entry()).toBe(true)
      })
    })

    describe('N5 MCP-shaped rules', () => {
      it.each(['mcp__a b__c', 'mcp__*'])('rule %s is not the proven MCP shape', rule => {
        expect(can({ permissions: { deny: [rule], ask: [rule] } })).toBe(false)
        expect(can({}, [rule])).toBe(false)
        expect(can({ permissions: { deny: ['mcp__srv__tool'], ask: ['mcp__srv__tool'] } })).toBe(true)
        expect(can({}, ['mcp__srv__tool'])).toBe(true)
      })
    })

    describe('N3 malformed evidence', () => {
      const market = { name: 'm', plugins: [{ name: 'p' }] }
      const known = join(pluginsDir, 'marketplaces', 'm')
      const cases: [string, () => void][] = [
        ['installed_plugins.json without the plugins key', () => fs.writeFileSync(registryPath, JSON.stringify({ version: 2 }))],
        ['installPath is the cache directory itself', () => writeRegistry('p@m', [record(cache)])],
        ['hooks is a regular file in the install dir', () => fs.writeFileSync(join(installDir, 'hooks'), 'x')],
        ['hooks is a dangling symlink', () => fs.symlinkSync(join(root, 'missing-hooks-target'), join(installDir, 'hooks'))],
        ['marketplace.json plugins is not an array', () => fs.writeFileSync(marketEntry, JSON.stringify({ ...market, plugins: { p: {} } }))],
        ['known_marketplaces.json is invalid JSON', () => fs.writeFileSync(knownPath, '{')],
        ['known_marketplaces.json installLocation is a number', () => fs.writeFileSync(knownPath, JSON.stringify({ m: { installLocation: 42 } }))],
      ]
      it.each(cases)('%s withholds; the clean layout qualifies', (_label, breakIt) => {
        expect(canPlugin()).toBe(true)
        breakIt()
        expect(canPlugin()).toBe(false)
        install()
        writeMarketplace()
        writeRegistry('p@m', [record()])
        expect(canPlugin()).toBe(true)
      })
      it('known_marketplaces.json entry is not a plain object', () => {
        const clean = JSON.stringify({ m: { installLocation: known } })
        fs.writeFileSync(knownPath, JSON.stringify({ m: 42 }))
        expect(canPlugin()).toBe(false)
        fs.writeFileSync(knownPath, clean)
        expect(canPlugin()).toBe(true)
      })
    })

    describe('N4 directory rules with a trailing slash', () => {
      it.each(['deny', 'ask'])('%s rule on a parent directory of the reference withholds', key => {
        expect(can({ permissions: { [key]: ['Read(reference/)'] } })).toBe(false)
        expect(can({ permissions: { [key]: ['Read(docs/)'] } })).toBe(false)
        expect(can({ permissions: { [key]: ['Read(never-match/)'] } })).toBe(true)
      })
    })
  })
})
