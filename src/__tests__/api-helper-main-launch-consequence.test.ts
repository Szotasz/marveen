import { apiHelperLaunchContext } from './helpers/api-helper-launch-context.js'
// Refs #3486: no sockets, external services, or real credentials.
import { afterAll, describe, it, expect, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, rmSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apiHelperReference } from './helpers/api-helper-reference.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'api-helper-consequence-')))
const repo = join(__dirname, '..', '..')
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})
const state = {
  lang: 'hu' as 'hu' | 'en',
  compact: '0',
  excluded: new Set<string>(),
  customDirs: new Map<string, string>(),
}
mkdirSync(join(root, 'store'))
cpSync(join(repo, 'docs/rules'), join(root, 'docs/rules'), { recursive: true })
vi.mock('../config.js', () => ({
  PROJECT_ROOT: root, STORE_DIR: join(root, 'store'), MAIN_AGENT_ID: 'chief', BOT_NAME: 'Chief',
  OWNER_NAME: 'Owner', CHANNEL_PROVIDER: 'telegram', WEB_PORT: 3420, OWNER_DRIVE_FOLDER: '',
  DASHBOARD_PUBLIC_URL: '', AGENT_API_ORIGIN: '', APP_TZ: 'UTC',
}))
vi.mock('../web/agent-text-lang.js', () => ({ agentTextLang: () => state.lang }))
vi.mock('../settings-store.js', () => ({ getEffectiveSettingValue: (key: string) => key === 'CLAUDEMD_COMPACT' ? state.compact : '' }))
vi.mock('../web/agent-config.js', () => ({
  agentDir: (name: string) => state.customDirs.get(name) ?? join(root, 'workers with spaces', name),
  agentConfigRoot: () => join(root, 'workers with spaces'),
  agentExcludesRootClaudeMd: (name: string) => state.excluded.has(name),
  listAgentNames: () => [], readAgentCapabilities: () => [],
}))
vi.mock('../web/agent-team.js', () => ({ resolveAgentSecurityProfile: () => 'default' }))
const realScaffold = await import('../web/agent-scaffold.js')
const { generatedBlockBody } = await import('../web/generated-block-preserve.js')

const rootFile = join(root, 'CLAUDE.md')
const childDir = (name: string) => join(root, 'workers with spaces', name)
const launchFor = (name: string) => apiHelperLaunchContext(root, name === 'chief' ? root : childDir(name))
const blockOf = (file: string) => generatedBlockBody(readFileSync(file, 'utf8'), 'api-helper')
const commands = (body: string) => body.split('\n').filter(l => l.startsWith('bash '))
const docRef = (lang: string) => `docs/rules/api-helper.${lang}.md`
const begin = '<!-- BEGIN GENERATED: api-helper (auto-generated, do not edit by hand) -->'

function setup(lang: 'hu' | 'en', child: string): string {
  state.lang = lang
  state.compact = '0'
  writeFileSync(rootFile, '# Root owner text\n')
  mkdirSync(childDir(child), { recursive: true })
  const childFile = join(childDir(child), 'CLAUDE.md')
  writeFileSync(childFile, '# Child owner text\n')
  return childFile
}

for (const lang of ['hu', 'en'] as const) describe(`${lang}: main agent without preflight leaves a complete root block`, () => {
  it('a stock install: the dashboard pass leaves the complete body in the root block, and a qualifying sub-agent gets the reference body', () => {
    const child = `consequence-a-${lang}`
    const childFile = setup(lang, child)
    try {
      // 1. The dashboard pass: no launch context.
      realScaffold.ensureApiHelperSection('chief')
      expect(blockOf(rootFile)).toBe(`\n${realScaffold.buildLegacyApiHelperBody('chief')}\n`)
      const rootText = readFileSync(rootFile, 'utf8')

      // 2. The sub-agent's start-time pass: no launch context.
      realScaffold.ensureApiHelperSection(child)
      expect(blockOf(childFile)).toBe(`\n${realScaffold.buildLegacyApiHelperBody(child)}\n`)

      // 3. The sub-agent's preflight.
      realScaffold.ensureApiHelperSection(child, launchFor(child))
      const body = blockOf(childFile)!.trim()
      expect(body).toBe(realScaffold.buildApiHelperBody(child, launchFor(child)))
      expect(body).not.toBe(realScaffold.buildLegacyApiHelperBody(child))
      expect(body).not.toBe(realScaffold.buildApiHelperInheritedBody(child))
      expect(body).toContain(docRef(lang))
      expect(body).toContain('AGENT = `' + child + '`')
      expect(body).toContain('MAIN_AGENT = `chief`')
      expect(commands(apiHelperReference(body))).toEqual(commands(realScaffold.buildLegacyApiHelperBody(child)))

      // 4. The root file was never touched by the sub-agent passes.
      expect(readFileSync(rootFile, 'utf8')).toBe(rootText)

      // 5. Positive control: a main-launch preflight (the old behaviour) shortens the root block,
      // and then the sub-agent gets the inherited body.
      realScaffold.ensureApiHelperSection('chief', launchFor('chief'))
      expect(blockOf(rootFile)).not.toBe(`\n${realScaffold.buildLegacyApiHelperBody('chief')}\n`)
      expect(blockOf(rootFile)).toContain(docRef(lang))
      realScaffold.ensureApiHelperSection(child, launchFor(child))
      expect(blockOf(childFile)).toBe(`\n${realScaffold.buildApiHelperInheritedBody(child)}\n`)

      // 6. The dashboard pass restores the complete root body; the sub-agent is back on the reference body.
      realScaffold.ensureApiHelperSection('chief')
      expect(blockOf(rootFile)).toBe(`\n${realScaffold.buildLegacyApiHelperBody('chief')}\n`)
      realScaffold.ensureApiHelperSection(child, launchFor(child))
      expect(blockOf(childFile)).toBe(`\n${body}\n`)
    } finally {
      rmSync(rootFile, { force: true })
    }
  })

  it('five rounds of dashboard pass, sub-agent start pass and sub-agent preflight never shorten the root block', () => {
    const child = `consequence-b-${lang}`
    const childFile = setup(lang, child)
    try {
      realScaffold.ensureApiHelperSection('chief')
      const rootText = readFileSync(rootFile, 'utf8')
      for (let round = 0; round < 5; round++) {
        realScaffold.ensureApiHelperSection('chief')
        realScaffold.ensureApiHelperSection(child)
        realScaffold.ensureApiHelperSection(child, launchFor(child))
        expect(readFileSync(rootFile, 'utf8')).toBe(rootText)
        expect(blockOf(rootFile)).toBe(`\n${realScaffold.buildLegacyApiHelperBody('chief')}\n`)
        expect(blockOf(childFile)).toBe(`\n${realScaffold.buildApiHelperBody(child, launchFor(child))}\n`)
        expect(blockOf(childFile)).not.toBe(`\n${realScaffold.buildApiHelperInheritedBody(child)}\n`)
      }
      expect(readFileSync(childFile, 'utf8').split(begin).length - 1).toBe(1)
    } finally {
      rmSync(rootFile, { force: true })
    }
  })
})

describe('production callers', () => {
  it('no production code passes a launch context except the preflight module', () => {
    const src = join(repo, 'src')
    const files = (readdirSync(src, { recursive: true }) as string[])
      .map(f => f.split('\\').join('/'))
      .filter(f => f.endsWith('.ts') && !f.startsWith('__tests__/') && !f.includes('/__tests__/'))
      .map(f => `src/${f}`)
    const text = (f: string) => readFileSync(join(repo, f), 'utf8')
    // A call with a second argument; the definition in agent-scaffold.ts is not a call.
    expect(files.filter(f => /(?<!function )ensureApiHelperSection\(\s*[^,)]+,/.test(text(f)))).toEqual(['src/web/api-helper-launch.ts'])
    expect(files.filter(f => f !== 'src/web/api-helper-launch-command.ts' && text(f).includes('api-helper-launch-command')))
      .toEqual(['src/web/agent-process.ts'])
    // Positive control: the walk sees the main agent's caller, the dashboard pass.
    expect(files).toContain('src/web.ts')
    expect(text('src/web.ts')).toContain('ensureApiHelperSection(MAIN_AGENT_ID)')
  })
})
