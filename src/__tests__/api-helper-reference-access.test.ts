import { apiHelperLaunchContext } from './helpers/api-helper-launch-context.js'
import { afterAll, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir, userInfo } from 'node:os'
import { agentCanReadApiHelperReference as checkAgentRead, agentInheritsRootApiHelper, canReadApiHelperReference } from '../web/api-helper-reference-access.js'
import { captureApiHelperLaunchContext } from '../web/api-helper-launch.js'

const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'api-helper-access-')))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
const reference = join(root, 'recipe.md')
fs.writeFileSync(reference, 'Complete recipe', { mode: 0o644 })
const config = join(root, 'agent-config.json')
const agentCanReadApiHelperReference = (reference: string, config: string | null) => checkAgentRead(reference, config, apiHelperLaunchContext(root))

it('proves current access and handles an explicitly configured OS identity conservatively', () => {
  expect(canReadApiHelperReference(reference, null)).toBe(true)
  fs.writeFileSync(config, JSON.stringify({ runAsUser: userInfo().username }))
  expect(agentCanReadApiHelperReference(reference, config)).toBe(process.getuid?.() === 0)
})

it('falls back for inspection errors, even when the file exists', () => {
  const loop = join(root, 'symlink-loop')
  fs.symlinkSync(loop, loop)
  expect(canReadApiHelperReference(loop, null)).toBe(false)
  fs.mkdirSync(join(root, 'config-directory'))
  expect(agentCanReadApiHelperReference(reference, join(root, 'config-directory'))).toBe(false)
})

it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')('rejects unreadable files and non-traversable ancestors as the current identity', () => {
  const dir = join(root, 'private-ancestor')
  fs.mkdirSync(dir, { mode: 0o700 })
  const target = join(dir, 'recipe.md')
  fs.writeFileSync(target, 'Complete recipe', { mode: 0o600 })
  expect(canReadApiHelperReference(target, null)).toBe(true)
  try {
    fs.chmodSync(target, 0o000)
    expect(canReadApiHelperReference(target, null)).toBe(false)
    expect(fs.statSync(target).mode & 0o777).toBe(0)
    fs.chmodSync(target, 0o600)
    fs.chmodSync(dir, 0o600)
    expect(canReadApiHelperReference(target, null)).toBe(false)
    expect(fs.statSync(dir).mode & 0o777).toBe(0o600)
  } finally { fs.chmodSync(dir, 0o700) }
})

it('falls back when another identity cannot be assumed or does not exist', () => {
  expect(canReadApiHelperReference(reference, 'unknown-api-helper-user')).toBe(false)
  if (process.getuid?.() !== 0 && userInfo().username !== 'nobody') {
    expect(canReadApiHelperReference(reference, 'nobody')).toBe(false)
  }
})

// Real identity changes need root; no sudo rules or host account changes are required.
// This case runs on root Linux CI and skips explicitly on unprivileged workstations.
let otherUserAvailable = false
if (process.platform !== 'win32' && process.getuid?.() === 0) {
  try { otherUserAvailable = Number(execFileSync('id', ['-u', 'nobody'], { encoding: 'utf8' }).trim()) !== 0 } catch { /* unavailable */ }
}
describe.skipIf(!otherUserAvailable)('actual different OS identity (nobody)', () => {
  it('reads a public reference, rejects private ancestors/files, and leaves unrelated content untouched', () => {
    fs.chmodSync(root, 0o755)
    const docs = join(root, 'docs')
    const rules = join(docs, 'rules')
    fs.mkdirSync(rules, { recursive: true, mode: 0o755 })
    const target = join(rules, 'recipe.md')
    fs.writeFileSync(target, 'Complete recipe', { mode: 0o644 })
    const unrelated = join(docs, 'private.txt')
    fs.writeFileSync(unrelated, 'Unrelated', { mode: 0o600 })
    fs.writeFileSync(config, JSON.stringify({ runAsUser: 'nobody' }))
    expect(agentCanReadApiHelperReference(target, config)).toBe(true)
    for (const [path, privateMode, normalMode] of [[root, 0o700, 0o755], [docs, 0o700, 0o755], [docs, 0o710, 0o755], [rules, 0o700, 0o755], [target, 0o600, 0o644]] as const) {
      fs.chmodSync(path, privateMode)
      expect(agentCanReadApiHelperReference(target, config)).toBe(false)
      expect(fs.statSync(path).mode & 0o777).toBe(privateMode)
      fs.chmodSync(path, normalMode)
    }
    expect(fs.statSync(unrelated).mode & 0o777).toBe(0o600)
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('Unrelated')
  })

  it('proves root CLAUDE.md inheritance for nobody only when root CLAUDE.md is actually readable as nobody', () => {
    fs.chmodSync(root, 0o755)
    const proj = join(root, 'nobody-root-inherit')
    const child = join(proj, 'workers with spaces', 'child')
    fs.mkdirSync(child, { recursive: true, mode: 0o755 })
    fs.chmodSync(proj, 0o755)
    fs.chmodSync(join(proj, 'workers with spaces'), 0o755)
    const rootBody = '## Dashboard calls\nShared rules.'
    const rootClaude = join(proj, 'CLAUDE.md')
    fs.writeFileSync(rootClaude, `<!-- BEGIN GENERATED: api-helper (auto-generated, do not edit by hand) -->\n${rootBody}\n<!-- END GENERATED: api-helper -->\n`, { mode: 0o644 })
    const childCfg = join(child, 'agent-config.json')
    fs.writeFileSync(childCfg, JSON.stringify({ runAsUser: 'nobody' }), { mode: 0o644 })
    const opts = {
      projectRoot: proj,
      agentDir: child,
      configPath: childCfg,
      rootClaudeMdPath: rootClaude,
      expectedRootBlockBody: rootBody,
      excludedByConfig: false,
      managedSettingsPaths: [] as string[],
      launch: apiHelperLaunchContext(proj, child),
    }
    expect(agentInheritsRootApiHelper(opts)).toBe(true)
    fs.chmodSync(rootClaude, 0o600)
    expect(agentInheritsRootApiHelper(opts)).toBe(false)
    expect(fs.statSync(rootClaude).mode & 0o777).toBe(0o600)
    fs.chmodSync(rootClaude, 0o644)
  })
})

describe('agentInheritsRootApiHelper', () => {
  const expectedBody = '## Dashboard calls: the helper\nShared instructions.'
  const rootBlock = (body = expectedBody) =>
    `# Main\n\n<!-- BEGIN GENERATED: api-helper (auto-generated, do not edit by hand) -->\n${body}\n<!-- END GENERATED: api-helper -->\n`

  function makeTree(label: string) {
    const base = fs.mkdtempSync(join(root, `inherit-${label}-`))
    const projectRoot = join(base, 'project with spaces')
    const agentDir = join(projectRoot, 'agents with spaces', 'worker-a')
    fs.mkdirSync(agentDir, { recursive: true })
    const rootClaudeMdPath = join(projectRoot, 'CLAUDE.md')
    fs.writeFileSync(rootClaudeMdPath, rootBlock(), 'utf8')
    const configPath = join(agentDir, 'agent-config.json')
    const check = (overrides: Partial<Parameters<typeof agentInheritsRootApiHelper>[0]> = {}) =>
      agentInheritsRootApiHelper({
        projectRoot,
        agentDir,
        configPath,
        rootClaudeMdPath,
        expectedRootBlockBody: expectedBody,
        excludedByConfig: false,
        managedSettingsPaths: [],
        launch: apiHelperLaunchContext(projectRoot, agentDir),
        ...overrides,
      })
    return { base, projectRoot, agentDir, rootClaudeMdPath, configPath, check }
  }

  it('proves inheritance for a local descendant child with matching root block and clean settings', () => {
    const t = makeTree('ok')
    expect(t.check()).toBe(true)
    fs.writeFileSync(t.configPath, JSON.stringify({ engine: 'claude', securityProfile: 'default' }))
    fs.mkdirSync(join(t.agentDir, '.claude'), { recursive: true })
    fs.writeFileSync(join(t.agentDir, '.claude', 'settings.json'), JSON.stringify({ claudeMdExcludes: ['/unrelated/repo/CLAUDE.md'] }))
    fs.writeFileSync(join(t.agentDir, '.claude', 'settings.local.json'), JSON.stringify({ claudeMdExcludes: [] }))
    expect(t.check()).toBe(true)
  })

  it('rejects explicit exclusions via config, settings.json, settings.local.json, isolated config and managed settings', () => {
    const t = makeTree('exclude')
    expect(t.check({ excludedByConfig: true })).toBe(false)

    const dotClaude = join(t.agentDir, '.claude')
    fs.mkdirSync(dotClaude, { recursive: true })
    const settingsLocal = join(dotClaude, 'settings.local.json')
    for (const pattern of [t.rootClaudeMdPath, '../../CLAUDE.md', '**/CLAUDE.md', 'CLAUDE.md', '*.md', '**/{CLAUDE,LOCAL}.md']) {
      fs.writeFileSync(settingsLocal, JSON.stringify({ claudeMdExcludes: [pattern] }))
      expect(t.check(), `settings.local pattern ${pattern}`).toBe(false)
    }
    fs.rmSync(settingsLocal)
    expect(t.check()).toBe(true)

    const settingsMain = join(dotClaude, 'settings.json')
    fs.writeFileSync(settingsMain, JSON.stringify({ claudeMdExcludes: [t.rootClaudeMdPath] }))
    expect(t.check()).toBe(false)
    fs.rmSync(settingsMain)

    const isolatedDir = join(t.agentDir, '.claude-config')
    fs.mkdirSync(isolatedDir, { recursive: true })
    fs.writeFileSync(join(isolatedDir, 'settings.local.json'), JSON.stringify({ claudeMdExcludes: ['**/CLAUDE.md'] }))
    expect(t.check()).toBe(false)
    fs.rmSync(join(isolatedDir, 'settings.local.json'))

    const rootDotClaude = join(t.projectRoot, '.claude')
    fs.mkdirSync(rootDotClaude, { recursive: true })
    fs.writeFileSync(join(rootDotClaude, 'settings.local.json'), JSON.stringify({ claudeMdExcludes: [t.rootClaudeMdPath] }))
    expect(t.check()).toBe(false)
    fs.rmSync(join(rootDotClaude, 'settings.local.json'))

    const managedDir = join(t.base, 'managed')
    fs.mkdirSync(join(managedDir, 'managed-settings.d'), { recursive: true })
    const managedFile = join(managedDir, 'managed-settings.json')
    fs.writeFileSync(managedFile, JSON.stringify({ claudeMdExcludes: ['**/CLAUDE.md'] }))
    expect(t.check({ managedSettingsPaths: [managedFile] })).toBe(false)
    fs.writeFileSync(managedFile, '{}')
    fs.writeFileSync(join(managedDir, 'managed-settings.d', '10-exclude.json'), JSON.stringify({ claudeMdExcludes: [t.rootClaudeMdPath] }))
    expect(t.check({ managedSettingsPaths: [managedFile] })).toBe(false)
  })

  it('rejects alternate working directories, outside agentDirs, symlinks outside root, remote hosts and non-claude engines', () => {
    const t = makeTree('workdir')
    const outside = join(t.base, 'outside-agent')
    fs.mkdirSync(outside, { recursive: true })
    expect(t.check({ agentDir: outside })).toBe(false)
    expect(t.check({ agentDir: t.projectRoot })).toBe(false)

    const linkChild = join(t.projectRoot, 'agents with spaces', 'linked-worker')
    fs.symlinkSync(outside, linkChild, 'dir')
    expect(t.check({ agentDir: linkChild })).toBe(false)

    for (const cfg of [
      { workingDir: outside },
      { workingDir: join(t.projectRoot, 'agents with spaces') },
      { workingDir: 'relative/path' },
      { workdir: outside },
      { cwd: outside },
      { remoteHost: 'remote-box' },
      { remoteWorkdir: '/srv/agent' },
      { engine: 'codex' },
    ]) {
      fs.writeFileSync(t.configPath, JSON.stringify(cfg))
      expect(t.check(), JSON.stringify(cfg)).toBe(false)
    }

    // Explicit workingDir pointing at the agent's own directory still matches.
    fs.writeFileSync(t.configPath, JSON.stringify({ workingDir: t.agentDir }))
    expect(t.check()).toBe(true)
  })

  it('rejects unknown settings sources, malformed/unreadable settings, and missing or stale root blocks', () => {
    const t = makeTree('unknown')
    for (const cfg of [
      { claudeConfigDir: join(t.base, 'other-config') },
      { claudePlan: 'work-plan' },
      { plan: 'team' },
      { settingSources: [] },
      { settingSources: ['user'] },
      { settingsSources: ['local'] },
      { settingsPath: '/tmp/custom-settings.json' },
      { claudeArgs: ['--bare'] },
      { isolatedConfig: false },
      { claudeMdExcludes: [] },
    ]) {
      fs.writeFileSync(t.configPath, JSON.stringify(cfg))
      expect(t.check(), JSON.stringify(cfg)).toBe(false)
    }
    fs.writeFileSync(t.configPath, '{')
    expect(t.check()).toBe(false)
    fs.rmSync(t.configPath)

    const dotClaude = join(t.agentDir, '.claude')
    fs.mkdirSync(dotClaude, { recursive: true })
    const localSettings = join(dotClaude, 'settings.local.json')
    for (const raw of ['{', '[]', 'null', JSON.stringify({ settingSources: ['user'] }), JSON.stringify({ env: { CLAUDE_CONFIG_DIR: '/tmp/x' } }), JSON.stringify({ claudeMdExcludes: 'CLAUDE.md' }), JSON.stringify({ claudeMdExcludes: [123] })]) {
      fs.writeFileSync(localSettings, raw)
      expect(t.check(), raw).toBe(false)
    }
    fs.rmSync(localSettings)
    fs.symlinkSync(join(t.base, 'does-not-exist.json'), localSettings)
    expect(t.check()).toBe(false)
    fs.rmSync(localSettings)

    // Root CLAUDE.md missing block, stale body, or missing file.
    fs.writeFileSync(t.rootClaudeMdPath, '# Main without block\n')
    expect(t.check()).toBe(false)
    fs.writeFileSync(t.rootClaudeMdPath, rootBlock('## Outdated body'))
    expect(t.check()).toBe(false)
    fs.rmSync(t.rootClaudeMdPath)
    expect(t.check()).toBe(false)
  })

  it('uses the effective config root, runtime environment and policy cascade for inheritance', () => {
    const t = makeTree('effective')
    const launch = apiHelperLaunchContext(t.projectRoot, t.agentDir)
    expect(t.check({ launch })).toBe(true)
    expect(t.check({ launch: undefined })).toBe(false)
    for (const env of [{ CLAUDE_CODE_SIMPLE: '1' }, { CLAUDE_CODE_DISABLE_CLAUDE_MD: '1' }, { CLAUDE_MD_OTHER: '1' }]) {
      expect(t.check({ launch: { ...launch, env } })).toBe(false)
    }
    // User settings in the actual configured root, rather than a guessed
    // .claude-config, may exclude root instructions or veto Read.
    const userRoot = join(t.base, 'selected-login')
    fs.mkdirSync(userRoot)
    const userSettings = join(userRoot, 'settings.json')
    const selected = { ...launch, configDir: userRoot, env: { CLAUDE_CONFIG_DIR: userRoot } }
    expect(t.check({ launch: selected })).toBe(true)
    fs.writeFileSync(userSettings, JSON.stringify({ claudeMdExcludes: [t.rootClaudeMdPath] }))
    expect(t.check({ launch: selected })).toBe(false)
    fs.writeFileSync(userSettings, JSON.stringify({ permissions: { deny: ['Read'] } }))
    expect(t.check({ launch: selected })).toBe(false)
    fs.writeFileSync(userSettings, '{}')
    expect(t.check({ launch: selected })).toBe(true)
    expect(t.check({ launch: { ...selected, policySettings: [{ claudeMdExcludes: ['**/CLAUDE.md'] }] } })).toBe(false)
    expect(t.check({ launch: { ...selected, policySettings: [{ permissions: { deny: ['Read'] } }] } })).toBe(false)
    fs.appendFileSync(t.rootClaudeMdPath, rootBlock())
    expect(t.check({ launch: selected })).toBe(false)
  })
})

describe('effective launch tool access', () => {
  it('requires launch and matching policy-engine evidence even for an OS-readable file', () => {
    const launch = apiHelperLaunchContext(root)
    expect(canReadApiHelperReference(reference, null)).toBe(true)
    expect(checkAgentRead(reference, null)).toBe(false)
    expect(checkAgentRead(reference, null, launch)).toBe(true)
    for (const patch of [
      { policySettings: undefined }, { cliVersion: undefined }, { cliVersion: '99.0.0' },
      { bypassPermissions: false }, { disallowedTools: ['Read'] },
      { disallowedTools: ['Read(*)'] }, { disallowedTools: ['Read(**/*.md)'] },
      { env: { CLAUDE_CODE_SIMPLE: '1' } }, { env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' } },
      { env: { CLAUDE_CONFIG_DIR: join(root, 'different') } },
    ]) expect(checkAgentRead(reference, null, { ...launch, ...patch }), JSON.stringify(patch)).toBe(false)
  })

  it('rejects effective user, managed, flag and hook Read restrictions without changing settings', () => {
    const launch = apiHelperLaunchContext(root)
    const selected = join(root, 'effective-login')
    fs.mkdirSync(selected)
    const settings = join(selected, 'settings.json')
    const scoped = { ...launch, configDir: selected, env: { CLAUDE_CONFIG_DIR: selected, HOME: root } }
    for (const policy of [
      { permissions: { deny: ['Read'] } },
      { permissions: { deny: [`Read(/${reference})`] } }, // absolute // path
      { permissions: { ask: ['Read(**/*.md)'] } },
      { permissions: { disableBypassPermissionsMode: 'disable' } },
      { hooks: { PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: 'exit 2' }] }] } },
      { hooks: { PreToolUse: [{ matcher: '*', hooks: [] }] } },
      { enabledPlugins: { 'unknown@example': true } },
      { policyHelper: '/uninspected/helper' },
      { sandbox: { filesystem: { denyRead: [reference] } } },
      { env: { CLAUDE_CODE_DISABLE_CLAUDE_MD: '1' } },
    ]) {
      const bytes = JSON.stringify(policy)
      fs.writeFileSync(settings, bytes)
      expect(checkAgentRead(reference, null, scoped), bytes).toBe(false)
      expect(fs.readFileSync(settings, 'utf8')).toBe(bytes)
      fs.writeFileSync(settings, '{}')
      expect(checkAgentRead(reference, null, { ...scoped, policySettings: [policy] }), bytes).toBe(false)
      // The --settings file is also checked; it cannot be inferred from agent-config.
      const extra = join(root, 'flag-settings.json')
      fs.writeFileSync(extra, bytes)
      expect(checkAgentRead(reference, null, { ...scoped, extraSettingsPaths: [extra] }), bytes).toBe(false)
    }
    fs.writeFileSync(settings, JSON.stringify({
      permissions: { deny: ['Write', `Read(/${join(root, 'private', '**')})`] },
      hooks: { PreToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'exit 2' }] }] },
    }))
    expect(checkAgentRead(reference, null, scoped)).toBe(true)
  })

  it('captures the final cwd/config/env and refuses unsupported launch flags', () => {
    const home = join(root, 'fixture-home')
    const chosen = join(root, 'chosen-login')
    const env = { CLAUDE_CONFIG_DIR: chosen, HOME: home }
    const args = ['--dangerously-skip-permissions', '--model', 'claude-sonnet', '--disallowedTools', 'Write,Edit', '--settings', join(root, 'flags.json')]
    const launch = captureApiHelperLaunchContext(root, args, root, env, home)!
    expect(launch.cwd).toBe(root)
    expect(launch.configDir).toBe(chosen)
    expect(launch.disallowedTools).toEqual(['Write', 'Edit'])
    expect(launch.extraSettingsPaths).toEqual([join(root, 'flags.json')])
    expect(launch.policySettings).toBeUndefined() // capture alone is not proof
    expect(launch.env).not.toBe(env)
    for (const flag of ['--bare', '--setting-sources', '--settings', '--tools', '--channels', '--unknown']) {
      expect(captureApiHelperLaunchContext(root, [...args, flag], root, env, home), flag).toBeUndefined()
    }
    expect(captureApiHelperLaunchContext(root, [], root, {}, home)?.configDir).toBe(join(home, '.claude'))
  })
})
