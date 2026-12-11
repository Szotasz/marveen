// Refs #3486: no sockets, external services, or real credentials.
import { afterAll, describe, it, expect, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, chmodSync, statSync, openSync, closeSync, rmSync, readdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { apiHelperReference } from './helpers/api-helper-reference.js'

const root = mkdtempSync(join(tmpdir(), 'api-helper-pilot-'))
const repo = join(__dirname, '..', '..')
afterAll(() => rmSync(root, { recursive: true, force: true }))
const state = { lang: 'hu' as 'hu' | 'en', compact: '0' }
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
  agentDir: (name: string) => join(root, 'workers with spaces', name),
  agentConfigRoot: () => join(root, 'workers with spaces'), listAgentNames: () => [], readAgentCapabilities: () => [],
}))
vi.mock('../web/agent-team.js', () => ({ resolveAgentSecurityProfile: () => 'default' }))
const S = await import('../web/agent-scaffold.js')
const { generatedBlockBody } = await import('../web/generated-block-preserve.js')
const commands = (body: string) => body.split('\n').filter(l => l.startsWith('bash '))
const begin = '<!-- BEGIN GENERATED: api-helper (auto-generated, do not edit by hand) -->'
const end = '<!-- END GENERATED: api-helper -->'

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
