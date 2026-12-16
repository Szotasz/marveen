import { apiHelperLaunchContext } from './helpers/api-helper-launch-context.js'
// Refs #3486: no sockets, external services, or real credentials.
import { afterAll, describe, it, expect, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, chmodSync, statSync, openSync, closeSync, rmSync, readdirSync, symlinkSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { apiHelperReference } from './helpers/api-helper-reference.js'
import { apiHelperLaunchPrefix } from '../web/api-helper-launch-command.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'api-helper-pilot-')))
const outsideRoot = realpathSync(mkdtempSync(join(tmpdir(), 'api-helper-outside-')))
const repo = join(__dirname, '..', '..')
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outsideRoot, { recursive: true, force: true })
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
const launchFor = (name: string) => apiHelperLaunchContext(root, name === 'chief' ? root : (state.customDirs.get(name) ?? join(root, 'workers with spaces', name)))
const S = { ...realScaffold,
  buildApiHelperBody: (name: string) => realScaffold.buildApiHelperBody(name, launchFor(name)),
  ensureApiHelperSection: (name: string) => realScaffold.ensureApiHelperSection(name, launchFor(name)),
}
const { generatedBlockBody } = await import('../web/generated-block-preserve.js')
const commands = (body: string) => body.split('\n').filter(l => l.startsWith('bash '))
const begin = '<!-- BEGIN GENERATED: api-helper (auto-generated, do not edit by hand) -->'
const end = '<!-- END GENERATED: api-helper -->'

for (const lang of ['hu', 'en'] as const) describe(`${lang} launch fallback restoration`, () => {
  it.each([
    { host: null, runAsUser: 'synthetic-user' },
    { host: 'synthetic.invalid' },
  ])('restores complete instructions before skipped proof and CLI for %j', target => {
    state.lang = lang
    state.compact = '0'
    const name = `launch-${lang}-${target.host ? 'remote' : 'user'}`
    const dir = join(root, 'workers with spaces', name)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'CLAUDE.md')
    writeFileSync(file, '# Synthetic worker\n')
    // Begin with a genuinely shortened block from an earlier proven launch.
    realScaffold.ensureApiHelperSection(name, launchFor(name))
    expect(generatedBlockBody(readFileSync(file, 'utf8'), 'api-helper')).toBe(`\n${S.buildApiHelperBody(name)}\n`)
    expect(readFileSync(file, 'utf8')).not.toContain('memory-list')
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ runAsUser: target.runAsUser, remoteHost: target.host }))

    // This is the existing unconditional start-time scaffold call: no evidence.
    realScaffold.ensureApiHelperSection(name)
    const restored = readFileSync(file, 'utf8')
    expect(generatedBlockBody(restored, 'api-helper')).toBe(`\n${S.buildLegacyApiHelperBody(name)}\n`)
    const expected = join(dir, 'expected-full.md')
    const marker = join(dir, 'cli-marker')
    writeFileSync(expected, restored)
    const prefix = apiHelperLaunchPrefix(root, name, '', '/synthetic/claude', target, file)
    expect(prefix).toBe('')
    // The synthetic CLI checks the full instructions before recording success.
    execFileSync('/bin/sh', ['-c', `${prefix}cmp "$1" "$2" && printf launched > "$3"`, 'synthetic-cli', file, expected, marker], { env: { PATH: '/usr/bin:/bin' } })
    expect(readFileSync(marker, 'utf8')).toBe('launched')
    expect(readFileSync(file, 'utf8')).toBe(restored)
    realScaffold.ensureApiHelperSection(name)
    expect(readFileSync(file, 'utf8')).toBe(restored)
  })

  it('unavailable launch or policy evidence cannot retain shortened instructions', () => {
    state.lang = lang
    state.compact = '0'
    const name = `unproven-${lang}`
    const dir = join(root, 'workers with spaces', name)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'CLAUDE.md')
    writeFileSync(file, '# Synthetic worker\n')
    for (const launch of [undefined, { ...launchFor(name), policySettings: undefined }]) {
      realScaffold.ensureApiHelperSection(name, launchFor(name))
      expect(readFileSync(file, 'utf8')).not.toContain('memory-list')
      realScaffold.ensureApiHelperSection(name, launch)
      expect(generatedBlockBody(readFileSync(file, 'utf8'), 'api-helper')).toBe(`\n${S.buildLegacyApiHelperBody(name)}\n`)
    }
  })
})

for (const lang of ['hu', 'en'] as const) describe(`${lang} shipped recipe pilot`, () => {
  it.each(['chief', 'worker-a', 'worker-b'])('binds %s and preserves every previous recipe command', name => {
    state.lang = lang
    const inline = S.buildApiHelperBody(name)
    const target = join(root, 'docs', 'rules', `api-helper.${lang}.md`)
    expect(inline).toContain(target)
    expect(readFileSync(target, 'utf-8')).toBe(readFileSync(join(repo, 'docs', 'rules', `api-helper.${lang}.md`), 'utf-8'))
    expect(inline).not.toContain('@')
    expect(inline).not.toContain('```')
    expect(inline).not.toContain('.dashboard-token')
    expect(inline).toContain(`AGENT = \`${name}\``)
    expect(inline).toContain('MAIN_AGENT = `chief`')
    for (const kind of ['memoria', 'naplo', 'uzenet'] as const) expect(inline).toContain(S.apiPayloadPath(name, kind))
    expect(inline).toContain(lang === 'en' ? 'never put it on the command line' : 'soha ne tedd parancssorba')
    expect(inline).toContain(lang === 'en' ? 'One file, one send' : 'Egy fájl, egy küldés')
    expect(inline.length).toBeLessThan(S.buildLegacyApiHelperBody(name).length * 0.6)
    const recipes = apiHelperReference(inline)
    expect(commands(recipes)).toEqual(commands(S.buildLegacyApiHelperBody(name)))
    // Build actual Python helper requests from all non-message recipes, without opening a socket or reading a token.
    const script = `import json,runpy,shlex,sys\nm=runpy.run_path(sys.argv[1])\nresults=[]\nfor line in json.loads(sys.argv[2]):\n a=shlex.split(line)[2:]\n if a[0]=='message': continue\n a=[x.replace('<ID>','42').replace('KULCSSZO','ékezetes keresés') for x in a]\n results.append(m['build_request'](a[0],a[1:])[:3])\nprint(json.dumps(results))`
    for (const kind of ['memoria', 'naplo'] as const) {
      const p = S.apiPayloadPath(name, kind)
      mkdirSync(join(p, '..'), { recursive: true })
      writeFileSync(p, 'Text `literal` $(literal)')
    }
    const output = join(root, 'request-output.json')
    const fd = openSync(output, 'w')
    try { execFileSync('python3', ['-c', script, join(repo, 'scripts/lib/marveen_api.py'), JSON.stringify(commands(recipes))], { stdio: ['ignore', fd, 'inherit'] }) } finally { closeSync(fd) }
    const requests = JSON.parse(readFileSync(output, 'utf-8'))
    expect(requests).toHaveLength(8)
    expect(requests[0]).toEqual(['POST', '/api/memories', { agent_id: name, category: 'warm', keywords: 'kulcsszo1, kulcsszo2', content: 'Text `literal` $(literal)' }])
    expect(requests[5]).toEqual(['POST', '/api/daily-log', { agent_id: name, content: 'Text `literal` $(literal)' }])
  })

  it.each(['none', 'body', 'hash'])('shrinks an old long block with a %s record, rescues hand lines, and is idempotent', record => {
    state.lang = lang
    state.compact = '1' // pilot is independent of the older opt-in compact system
    const name = `migration-${lang}-${record}`
    const dir = join(root, 'workers with spaces', name)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'CLAUDE.md')
    const old = `\n${S.buildLegacyApiHelperBody(name)}\n`
    const hand = '\nLocal hand-written rule.\n```text\nKeep this example.\n```\n'
    const outside = '# Owner text\n\n<!-- BEGIN GENERATED: soul -->\nUnchanged soul\n<!-- END GENERATED: soul -->\n'
    writeFileSync(file, `${outside}${begin}${old.replace('```bash', hand + '```bash')}${end}\n`)
    const recordPath = join(root, 'store/generated-blocks.json')
    const value = record === 'body' ? { body: old } : createHash('sha256').update(old).digest('hex').slice(0, 32)
    writeFileSync(recordPath, JSON.stringify(record === 'none' ? {} : { [file]: { 'api-helper': value } }))
    S.ensureApiHelperSection(name)
    const once = readFileSync(file, 'utf-8')
    expect(once.startsWith(outside)).toBe(true)
    expect(generatedBlockBody(once, 'api-helper')).toBe(`\n${S.buildApiHelperBody(name)}\n`)
    expect(once.slice(once.indexOf(end) + end.length)).toContain(hand.trim())
    expect(once).not.toContain('memory-list') // old generated recipes must not spill outside the short block
    expect(once.length).toBeLessThan(old.length)
    S.ensureApiHelperSection(name)
    expect(readFileSync(file, 'utf-8')).toBe(once)
    state.compact = '0'
  })
})

// Use the real npm build command, compiler, sources and stamp script in a scratch
// install. No stub compiler or reconstructed packaging command can mask regressions.
let buildFixtureReady = false
it.each([
  { label: 'private references', fileMode: 0o600, directoryMode: 0o755 },
  { label: 'private directories', fileMode: 0o600, directoryMode: 0o700 },
  { label: 'accessible references', fileMode: 0o644, directoryMode: 0o755 },
  { label: 'unreadable references', fileMode: 0o000, directoryMode: 0o755 },
])('production build preserves $label and chooses references by actual access', ({ fileMode, directoryMode }) => {
  if (!buildFixtureReady) {
    for (const file of ['package.json', 'tsconfig.json', 'tsconfig.build.json', 'scripts/package-api-helper-rules.cjs', 'scripts/write-built-commit.cjs']) {
      mkdirSync(join(root, file, '..'), { recursive: true })
      cpSync(join(repo, file), join(root, file))
    }
    cpSync(join(repo, 'src'), join(root, 'src'), {
      recursive: true, filter: path => !path.includes('__tests__') && !path.endsWith('.test.ts'),
    })
    symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'dir')
    buildFixtureReady = true
  }
  const dirs = [root, join(root, 'docs'), join(root, 'docs/rules')]
  const targets = ['hu', 'en'].map(lang => join(root, `docs/rules/api-helper.${lang}.md`))
  const originals = targets.map(path => readFileSync(path))
  const unrelated = join(root, 'docs/private-notes.md')
  writeFileSync(unrelated, 'Unrelated user documentation', { mode: 0o600 })
  const nested = join(root, 'docs/private-directory')
  mkdirSync(nested, { recursive: true, mode: 0o700 })
  writeFileSync(join(nested, 'notes'), 'Private nested content', { mode: 0o600 })
  // Capture all documentation, including unrelated entries, before the build.
  const snapshot = (dir: string): unknown => ({
    mode: statSync(dir).mode,
    entries: Object.fromEntries(readdirSync(dir).sort().map(name => {
      const path = join(dir, name)
      return [name, statSync(path).isDirectory() ? snapshot(path) : {
        mode: statSync(path).mode, bytes: readFileSync(path).toString('base64'),
      }]
    })),
  })
  try {
    for (const path of dirs) chmodSync(path, directoryMode)
    targets.forEach((path, i) => {
      writeFileSync(path, Buffer.concat([originals[i], Buffer.from('\nUser-edited reference content.\n')]))
      chmodSync(path, fileMode)
    })
    // Unreadable contents cannot be snapshotted as an unprivileged user. Save
    // bytes before restricting access, and verify them after restoring it below.
    const before = fileMode === 0 ? null : snapshot(join(root, 'docs'))
    const unrelatedBefore = snapshot(nested)
    execFileSync('npm', ['run', 'build', '--offline'], {
      cwd: root, encoding: 'utf8', timeout: 180000,
      env: {
        ...process.env, npm_config_cache: join(root, 'npm-cache'), npm_config_update_notifier: 'false',
        npm_config_userconfig: join(root, 'empty-npmrc'), npm_config_globalconfig: join(root, 'empty-global-npmrc'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    expect(statSync(join(root, 'dist/web/api-helper-reference-access.js')).isFile()).toBe(true)
    for (const path of dirs) expect(statSync(path).mode & 0o7777).toBe(directoryMode)
    for (const path of targets) expect(statSync(path).mode & 0o7777).toBe(fileMode)
    if (before) expect(snapshot(join(root, 'docs'))).toEqual(before)
    expect(snapshot(nested)).toEqual(unrelatedBefore)
    expect(statSync(unrelated).mode & 0o7777).toBe(0o600)
    expect(readFileSync(unrelated, 'utf8')).toBe('Unrelated user documentation')
    for (const lang of ['hu', 'en'] as const) {
      state.lang = lang
      const body = S.buildApiHelperBody('build-access')
      if (fileMode === 0 && process.getuid?.() !== 0) {
        expect(body).toBe(S.buildLegacyApiHelperBody('build-access'))
      } else {
        expect(body).toContain(join(root, `docs/rules/api-helper.${lang}.md`))
        expect(body).not.toContain('```bash')
      }
    }
    targets.forEach((path, i) => {
      chmodSync(path, 0o600)
      expect(readFileSync(path)).toEqual(Buffer.concat([originals[i], Buffer.from('\nUser-edited reference content.\n')]))
    })
  } finally {
    targets.forEach((path, i) => { chmodSync(path, 0o600); writeFileSync(path, originals[i]) })
    for (const path of dirs) chmodSync(path, 0o755)
  }
}, 185000)

it('ships the production build through native, WSL and Docker installs', () => {
  for (const native of ['install-linux.sh', 'install-macos.sh']) expect(readFileSync(join(repo, native), 'utf-8')).toContain('npm run build')
  expect(readFileSync(join(repo, 'install-windows.ps1'), 'utf-8')).toContain('install-linux.sh')
  const docker = readFileSync(join(repo, 'Dockerfile'), 'utf-8')
  expect(docker).toContain('COPY . .')
  expect(docker).toContain('RUN npm run build')
  expect(docker).toContain('COPY --from=build --chown=root:root /src /opt/marveen-image')
  expect(readFileSync(join(repo, '.dockerignore'), 'utf-8').split('\n')).not.toContain('docs')
})

for (const lang of ['hu', 'en'] as const) {
  it(`${lang}: keeps full recipes for unknown identities/configs and missing references`, () => {
    state.lang = lang
    const name = `fallback-${lang}`
    const dir = join(root, 'workers with spaces', name)
    mkdirSync(dir, { recursive: true })
    const config = join(dir, 'agent-config.json')
    for (const raw of ['{', 'null', '[]', '{"runAsUser":42}', '{"runAsUser":"unknown-api-helper-user"}', '{"remoteHost":"other-host"}']) {
      writeFileSync(config, raw)
      expect(S.buildApiHelperBody(name)).toBe(S.buildLegacyApiHelperBody(name))
    }
    writeFileSync(config, '{}')
    const target = join(root, `docs/rules/api-helper.${lang}.md`)
    const doc = readFileSync(target)
    try {
      // A directory in place of a regular reference is an inspection failure.
      rmSync(target)
      mkdirSync(target)
      expect(S.buildApiHelperBody(name)).toBe(S.buildLegacyApiHelperBody(name))
      rmSync(target, { recursive: true })
      expect(S.buildApiHelperBody(name)).toBe(S.buildLegacyApiHelperBody(name))
    } finally { writeFileSync(target, doc) }
  })

  it.each(['none', 'body', 'hash'])(`${lang}: pointer to full fallback preserves hand lines with %s record`, record => {
    state.lang = lang
    const name = `reverse-${lang}-${record}`
    const dir = join(root, 'workers with spaces', name)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'CLAUDE.md')
    const short = `\n${S.buildApiHelperBody(name)}\n`
    const hand = '\nHandwritten local instruction.\n'
    writeFileSync(file, `Owner text\n${begin}${short}${hand}${end}\n`)
    const value = record === 'body' ? { body: short } : createHash('sha256').update(short).digest('hex').slice(0, 32)
    writeFileSync(join(root, 'store/generated-blocks.json'), JSON.stringify(record === 'none' ? {} : { [file]: { 'api-helper': value } }))
    writeFileSync(join(dir, 'agent-config.json'), '{"runAsUser":"unknown-api-helper-user"}')
    S.ensureApiHelperSection(name)
    const once = readFileSync(file, 'utf8')
    expect(generatedBlockBody(once, 'api-helper')).toBe(`\n${S.buildLegacyApiHelperBody(name)}\n`)
    expect(once.slice(once.indexOf(end) + end.length)).toContain(hand.trim())
    expect(once).not.toContain('docs/rules/api-helper.')
    S.ensureApiHelperSection(name)
    expect(readFileSync(file, 'utf8')).toBe(once)
  })
}

function parsePlaceholders(text: string): Record<string, string> {
  return Object.fromEntries([...text.matchAll(/\b(AGENT|MAIN_AGENT|HELPER|MEMORY_FILE|LOG_FILE|MESSAGE_FILE) = `([^`]+)`/g)].map(m => [m[1], m[2]]))
}

function resolveInheritedRecipes(rootBlock: string, childBlock: string): string {
  const refMatch = /`([^`]+docs\/rules\/api-helper\.(?:hu|en)\.md)`/.exec(rootBlock)
  expect(refMatch).not.toBeNull()
  const values = { ...parsePlaceholders(rootBlock), ...parsePlaceholders(childBlock) }
  return readFileSync(refMatch![1], 'utf8').replace(/\b(MAIN_AGENT|AGENT|HELPER|MEMORY_FILE|LOG_FILE|MESSAGE_FILE)\b/g, m => values[m] ?? m)
}

for (const lang of ['hu', 'en'] as const) describe(`${lang} root/child api-helper inheritance`, () => {
  const rootFile = join(root, 'CLAUDE.md')

  it('deduplicates shared rules for a guaranteed child while keeping unambiguous main-agent-only root identity', () => {
    state.lang = lang
    const childName = `inherit-child-${lang}`
    const childDir = join(root, 'workers with spaces', childName)
    const childFile = join(childDir, 'CLAUDE.md')
    mkdirSync(childDir, { recursive: true })
    writeFileSync(rootFile, '# Root owner text\n\n<!-- BEGIN GENERATED: soul -->\nMain soul\n<!-- END GENERATED: soul -->\n')
    writeFileSync(childFile, '# Child owner text\n\n<!-- BEGIN GENERATED: soul -->\nChild soul\n<!-- END GENERATED: soul -->\n')
    try {
      // Before root CLAUDE.md carries the root api-helper block, child stays self-contained.
      const beforeRoot = S.buildApiHelperBody(childName)
      expect(beforeRoot).toContain(`docs/rules/api-helper.${lang}.md`)
      expect(beforeRoot).toContain(lang === 'en' ? 'One file, one send' : 'Egy fájl, egy küldés')

      S.ensureApiHelperSection('chief')
      const rootText = readFileSync(rootFile, 'utf8')
      const rootBody = generatedBlockBody(rootText, 'api-helper')?.trim() ?? ''
      expect(rootText).toContain('<!-- BEGIN GENERATED: soul -->\nMain soul\n<!-- END GENERATED: soul -->')
      expect(rootBody).toContain(lang === 'en' ? 'Main agent only (chief; sub-agents use the values in their own `CLAUDE.md`)' : 'Csak a fő ügynök (chief) saját értékei (al-ügynök a saját `CLAUDE.md`-jében kapott értékeket használja)')
      expect(rootBody).toContain('AGENT = `chief`')
      expect(rootBody).toContain('MAIN_AGENT = `chief`')
      expect(rootBody).toContain(lang === 'en' ? 'One file, one send' : 'Egy fájl, egy küldés')
      expect(commands(apiHelperReference(rootBody))).toEqual(commands(S.buildLegacyApiHelperBody('chief')))

      S.ensureApiHelperSection(childName)
      const childText = readFileSync(childFile, 'utf8')
      const childBody = generatedBlockBody(childText, 'api-helper')?.trim() ?? ''
      expect(childText).toContain('<!-- BEGIN GENERATED: soul -->\nChild soul\n<!-- END GENERATED: soul -->')
      expect(childBody).toBe(S.buildApiHelperInheritedBody(childName))
      expect(childBody).not.toContain('@')
      expect(childBody).not.toContain('```')
      expect(childBody).not.toContain('.dashboard-token')
      expect(childBody).not.toContain(lang === 'en' ? 'One file, one send' : 'Egy fájl, egy küldés')
      expect(childBody).not.toContain(lang === 'en' ? 'never put it on the command line' : 'soha ne tedd parancssorba')
      expect(childBody).not.toContain(`docs/rules/api-helper.${lang}.md`)
      expect(childBody).not.toContain('MAIN_AGENT =')
      expect(childBody).not.toContain('HELPER =')
      expect(childBody).toContain(`AGENT = \`${childName}\``)
      for (const kind of ['memoria', 'naplo', 'uzenet'] as const) expect(childBody).toContain(S.apiPayloadPath(childName, kind))
      expect(childBody.length).toBeLessThan(beforeRoot.length * 0.5)

      // Combined root shared rules + child own placeholders yield every exact recipe command with space-safe paths.
      const combined = resolveInheritedRecipes(rootBody, childBody)
      expect(commands(combined)).toEqual(commands(S.buildLegacyApiHelperBody(childName)))

      // Second start is idempotent for both root and child.
      S.ensureApiHelperSection('chief')
      S.ensureApiHelperSection(childName)
      expect(readFileSync(rootFile, 'utf8')).toBe(rootText)
      expect(readFileSync(childFile, 'utf8')).toBe(childText)
    } finally {
      rmSync(rootFile, { force: true })
    }
  })

  it('preserves self-contained fallback on explicit root exclusion (config and settings.local) and uncertain inheritance', () => {
    state.lang = lang
    const name = `uncertain-${lang}`
    const dir = join(root, 'workers with spaces', name)
    mkdirSync(join(dir, '.claude'), { recursive: true })
    writeFileSync(rootFile, '# Root\n')
    try {
      S.ensureApiHelperSection('chief')
      const selfContained = (() => {
        state.excluded.add(name)
        try { return S.buildApiHelperBody(name) } finally { state.excluded.delete(name) }
      })()
      expect(selfContained).toContain(`docs/rules/api-helper.${lang}.md`)
      expect(selfContained).toContain(lang === 'en' ? 'One file, one send' : 'Egy fájl, egy küldés')
      expect(S.buildApiHelperBody(name)).toBe(S.buildApiHelperInheritedBody(name))

      // Explicit exclusion via ROOT_CLAUDEMD_EXCLUDE_AGENTS.
      state.excluded.add(name)
      expect(S.buildApiHelperBody(name)).toBe(selfContained)
      state.excluded.delete(name)

      // Explicit exclusion via .claude/settings.local.json and .claude/settings.json.
      const localSettings = join(dir, '.claude', 'settings.local.json')
      for (const payload of [
        JSON.stringify({ claudeMdExcludes: [rootFile] }),
        JSON.stringify({ claudeMdExcludes: ['**/CLAUDE.md'] }),
        JSON.stringify({ claudeMdExcludes: ['../../CLAUDE.md'] }),
        JSON.stringify({ settingSources: ['user'] }),
        JSON.stringify({ env: { CLAUDE_CONFIG_DIR: '/tmp/other' } }),
        '{',
      ]) {
        writeFileSync(localSettings, payload)
        expect(S.buildApiHelperBody(name), payload).toBe(payload.includes('claudeMdExcludes') ? selfContained : S.buildLegacyApiHelperBody(name))
      }
      rmSync(localSettings, { force: true })
      expect(S.buildApiHelperBody(name)).toBe(S.buildApiHelperInheritedBody(name))

      writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify({ claudeMdExcludes: [rootFile] }))
      expect(S.buildApiHelperBody(name)).toBe(selfContained)
      rmSync(join(dir, '.claude', 'settings.json'), { force: true })

      // Alternate working directory, unknown settings source, or non-claude engine in agent-config.json.
      const cfg = join(dir, 'agent-config.json')
      for (const obj of [
        { workingDir: outsideRoot },
        { claudeConfigDir: join(outsideRoot, 'custom-claude-config') },
        { claudePlan: 'external-plan' },
        { settingSources: [] },
        { settingsPath: join(outsideRoot, 'settings.json') },
        { engine: 'codex' },
      ]) {
        writeFileSync(cfg, JSON.stringify(obj))
        expect(S.buildApiHelperBody(name), JSON.stringify(obj)).toBe(S.buildLegacyApiHelperBody(name))
      }
      rmSync(cfg, { force: true })

      // Agent directory outside PROJECT_ROOT or symlinked outside PROJECT_ROOT.
      const outsideAgent = join(outsideRoot, `outside-${lang}`)
      mkdirSync(outsideAgent, { recursive: true })
      state.customDirs.set(name, outsideAgent)
      expect(S.buildApiHelperBody(name)).toBe(S.buildLegacyApiHelperBody(name))
      const linkedAgent = join(root, 'workers with spaces', `linked-${lang}`)
      rmSync(linkedAgent, { recursive: true, force: true })
      symlinkSync(outsideAgent, linkedAgent, 'dir')
      state.customDirs.set(name, linkedAgent)
      expect(S.buildApiHelperBody(name)).toBe(S.buildLegacyApiHelperBody(name))
      state.customDirs.delete(name)

      // Remote host and inaccessible reference keep full inline legacy fallback even when root block exists.
      writeFileSync(cfg, JSON.stringify({ remoteHost: 'remote-host' }))
      expect(S.buildApiHelperBody(name)).toBe(S.buildLegacyApiHelperBody(name))
      rmSync(cfg, { force: true })

      const target = join(root, `docs/rules/api-helper.${lang}.md`)
      const savedDoc = readFileSync(target)
      try {
        rmSync(target)
        expect(S.buildApiHelperBody(name)).toBe(S.buildLegacyApiHelperBody(name))
      } finally {
        writeFileSync(target, savedDoc)
      }
    } finally {
      state.excluded.delete(name)
      state.customDirs.delete(name)
      rmSync(rootFile, { force: true })
    }
  })

  it.each(['none', 'body', 'hash'])(`migrates old full and short blocks with preserved hand lines and idempotence (%s record)`, record => {
    state.lang = lang
    const recordPath = join(root, 'store/generated-blocks.json')
    const writeRecord = (file: string, body: string) => {
      const value = record === 'body' ? { body } : createHash('sha256').update(body).digest('hex').slice(0, 32)
      writeFileSync(recordPath, JSON.stringify(record === 'none' ? {} : { [file]: { 'api-helper': value } }))
    }
    try {
      // 1. Main agent migrates from old full body AND old short pilot body to new root body, rescuing hand lines.
      const f = S.scaffoldFrags('chief')
      const oldMainShort = `\n${(lang === 'en' ? [
        '## Dashboard calls: the helper (this OVERRIDES the curl recipes)',
        `EVERY dashboard call goes through the helper: \`${f.apiHelper} <verb>\` (verbs: \`--help\`); do not run token curl. The helper reads the token; never put it on the command line.`,
        'Pass text only from a file: first Write into your own file below, then pass its path; never put text on the command line.',
        'One file, one send: write it, send it, and only then the next one; never prepare two in parallel (it is the same file, the second would overwrite the first). After a successful send the helper empties the file, and it stops with an error on an empty file: it never sends an old text.',
        `Recipe placeholders: AGENT = \`chief\`; MAIN_AGENT = \`chief\`; HELPER = \`${f.apiHelper}\`; MEMORY_FILE = \`${f.payload('memoria')}\`; LOG_FILE = \`${f.payload('naplo')}\`; MESSAGE_FILE = \`${f.payload('uzenet')}\`.`,
        `Recipes and error handling: read \`${join(root, 'docs', 'rules', 'api-helper.en.md')}\` when needed; replace the uppercase placeholders with the values above.`,
      ] : [
        '## Dashboard-hívások: a segéd (ez ÍRJA FELÜL a curl-recepteket)',
        `MINDEN dashboard-hívás a segéden megy: \`${f.apiHelper} <verb>\` (igék: \`--help\`); tokenes curl-t ne futtass. A tokent a segéd olvassa, soha ne tedd parancssorba.`,
        'Szöveget csak fájlból adj át: előbb Write a saját alábbi fájlodba, majd a fájl útját add át; szöveget soha ne tegyél parancssorba.',
        S.ONE_FILE_ONE_SEND,
        `Recept-helyettesítők: AGENT = \`chief\`; MAIN_AGENT = \`chief\`; HELPER = \`${f.apiHelper}\`; MEMORY_FILE = \`${f.payload('memoria')}\`; LOG_FILE = \`${f.payload('naplo')}\`; MESSAGE_FILE = \`${f.payload('uzenet')}\`.`,
        `Receptek és hibakezelés: olvasd el szükség esetén a \`${join(root, 'docs', 'rules', 'api-helper.hu.md')}\` fájlt; a nagybetűs helyettesítőket a fenti értékekre cseréld.`,
      ]).join('\n')}\n`
      const mainLegacy = `\n${S.buildLegacyApiHelperBody('chief')}\n`
      const mainPrefix = '# Main\n\n<!-- BEGIN GENERATED: soul -->\nUnchanged main soul\n<!-- END GENERATED: soul -->\n'
      for (const oldMain of [mainLegacy, oldMainShort]) {
        const mainHand = '\nMain agent handwritten rule.\n'
        writeFileSync(rootFile, `${mainPrefix}${begin}${oldMain}${mainHand}${end}\n`)
        writeRecord(rootFile, oldMain)
        S.ensureApiHelperSection('chief')
        const rootOnce = readFileSync(rootFile, 'utf8')
        expect(rootOnce.startsWith(mainPrefix)).toBe(true)
        expect(generatedBlockBody(rootOnce, 'api-helper')).toBe(`\n${S.buildApiHelperBody('chief')}\n`)
        const afterMainEnd = rootOnce.slice(rootOnce.indexOf(end) + end.length)
        expect(afterMainEnd).toContain(mainHand.trim())
        expect(afterMainEnd).not.toContain('Recept-helyettesítők:')
        expect(afterMainEnd).not.toContain('Recipe placeholders:')
        expect(rootOnce).not.toContain('memory-list')
        S.ensureApiHelperSection('chief')
        expect(readFileSync(rootFile, 'utf8')).toBe(rootOnce)
      }

      // 2. Child migrates from old full body AND from old short self-contained body to inherited body, rescuing hand lines.
      for (const variant of ['legacy', 'short'] as const) {
        const name = `child-mig-${lang}-${record}-${variant}`
        const dir = join(root, 'workers with spaces', name)
        mkdirSync(dir, { recursive: true })
        const file = join(dir, 'CLAUDE.md')
        state.excluded.add(name)
        const oldShort = `\n${S.buildApiHelperBody(name)}\n`
        state.excluded.delete(name)
        const oldBody = variant === 'legacy' ? `\n${S.buildLegacyApiHelperBody(name)}\n` : oldShort
        const hand = '\nChild handwritten rule.\n```text\nKeep child snippet.\n```\n'
        const prefix = '# Child\n\n<!-- BEGIN GENERATED: soul -->\nUnchanged child soul\n<!-- END GENERATED: soul -->\n'
        writeFileSync(file, `${prefix}${begin}${oldBody}${hand}${end}\n`)
        writeRecord(file, oldBody)
        S.ensureApiHelperSection(name)
        const once = readFileSync(file, 'utf8')
        expect(once.startsWith(prefix)).toBe(true)
        expect(generatedBlockBody(once, 'api-helper')).toBe(`\n${S.buildApiHelperInheritedBody(name)}\n`)
        expect(once.slice(once.indexOf(end) + end.length)).toContain(hand.trim())
        expect(once).not.toContain('memory-list')
        expect(once).not.toContain(`docs/rules/api-helper.${lang}.md`)
        S.ensureApiHelperSection(name)
        expect(readFileSync(file, 'utf8')).toBe(once)

        // Reverse migration: adding settings.local exclusion restores self-contained short block and preserves hand lines.
        const hand2 = '\nAdded while inherited.\n'
        writeFileSync(file, once.replace(end, `${hand2}${end}`))
        writeRecord(file, `\n${S.buildApiHelperInheritedBody(name)}\n`)
        mkdirSync(join(dir, '.claude'), { recursive: true })
        writeFileSync(join(dir, '.claude', 'settings.local.json'), JSON.stringify({ claudeMdExcludes: [rootFile] }))
        S.ensureApiHelperSection(name)
        const reversed = readFileSync(file, 'utf8')
        expect(generatedBlockBody(reversed, 'api-helper')).toBe(oldShort)
        expect(reversed.slice(reversed.indexOf(end) + end.length)).toContain(hand2.trim())
        expect(reversed.slice(reversed.indexOf(end) + end.length)).not.toContain('Dashboard-hívások: saját helyettesítők')
        expect(reversed.slice(reversed.indexOf(end) + end.length)).not.toContain('Dashboard calls: own placeholders')
        S.ensureApiHelperSection(name)
        expect(readFileSync(file, 'utf8')).toBe(reversed)
      }
    } finally {
      rmSync(rootFile, { force: true })
    }
  })
})
