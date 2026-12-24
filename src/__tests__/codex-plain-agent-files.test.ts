// A closed (codexSandbox=relay) Codex agent starts from plain instruction files only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const { sandbox } = await vi.hoisted(async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path')
  return { sandbox: fs.mkdtempSync(path.join(os.tmpdir(), 'codex-plain-files-')) }
})
vi.mock('../config.js', async original => ({
  ...await original<typeof import('../config.js')>(),
  get PROJECT_ROOT() { return sandbox },
  get STORE_DIR() { return join(sandbox, 'store') },
  CHANNEL_PROVIDER: 'telegram',
}))
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFileSync: vi.fn((file: string) => file === 'bash' ? 'exec codex\n' : ''),
}))
vi.mock('../platform.js', async original => ({
  ...await original<typeof import('../platform.js')>(), makeLazyBinResolver: (name: string) => () => name,
}))
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(), homedir: () => resolve('test-tmp', 'isolated-home'),
}))
vi.mock('../web/requeue-notice.js', () => ({ requeueAbandonedAndNotify: vi.fn() }))
vi.mock('../notify.js', () => ({ notifyChannel: vi.fn(), notifyTelegram: vi.fn() }))

const { engineBoundaryPath } = await import('../web/agent-engine-boundary.js')
const { preflightCodexHome, syncCodexInstructions } = await import('../web/agent-engine.js')
const { ensureProjectRootInClaudeMd, scaffoldAgentDir } = await import('../web/agent-scaffold.js')
const { ensureFederationClaudeMdSection, FEDERATION_BLOCK_BEGIN } = await import('../web/federation/onboarding.js')
const { _setFederationStoreDirForTest } = await import('../web/federation/config.js')
const { agentDir } = await import('../web/agent-config.js')
const { startAgentProcess } = await import('../web/agent-process.js')
const { initDatabase } = await import('../db.js')
const { logger } = await import('../logger.js')
const { seedAgentConfig } = await import('./helpers/engine-boundary-seed.js')

const NAME = 'plain'
const MARKER = 'marker-of-another-file'
const store = join(sandbox, 'store')
const home = join(sandbox, 'codex-home')
const outside = join(sandbox, 'outside.txt')
const dir = agentDir(NAME)
const relay = { engine: 'codex', codexConfigDir: home, codexSandbox: 'relay', codexIdentity: 'seat' } as const
const set = (config: Record<string, unknown>) => seedAgentConfig(dir, NAME, store, config)
const PLAIN: Record<string, string> = { 'CLAUDE.md': '# Mine\n', 'AGENTS.md': '# Old copy\n', '.mcp.json': '{"mcpServers":{}}' }
const LINKS: [string, (path: string) => void][] = [
  ['a link', path => symlinkSync(outside, path)],
  ['a second name of another file', path => linkSync(outside, path)],
]
const CASES = ['CLAUDE.md', 'AGENTS.md', 'AGENTS.override.md', '.mcp.json']
  .flatMap(file => LINKS.map(([what, make]) => [file, what, make] as const))
const place = (file: string, make: (path: string) => void) => {
  rmSync(join(dir, file), { force: true })
  make(join(dir, file))
}
const logged: string[] = []

initDatabase()
afterAll(() => rmSync(sandbox, { recursive: true, force: true }))
beforeEach(() => {
  for (const path of [engineBoundaryPath(store), join(sandbox, 'agents'), home, outside]) rmSync(path, { recursive: true, force: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'auth.json'), '')
  writeFileSync(outside, `{"mcpServers":{"${MARKER}":{"command":"x"}}}`)
  chmodSync(outside, 0o644)
  set(relay)
  for (const [file, text] of Object.entries(PLAIN)) writeFileSync(join(dir, file), text)
  logged.length = 0
  for (const level of ['info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
      logged.push(args.map(a => JSON.stringify(a, (_k, v) => v instanceof Error ? v.message : v)).join(' '))
    }) as never)
  }
})

describe('a closed agent', () => {
  it.each(CASES)('does not start with %s as %s', async (file, _what, make) => {
    place(file, make)
    const before = readdirSync(dir).sort()
    const result = await startAgentProcess(NAME)
    expect(result.ok).toBe(false)
    expect(result.error).toContain(`${join(dir, file)}: it must be a plain file`)
    // Nothing was read into, written to or narrowed anywhere.
    expect(result.error).not.toContain(MARKER)
    expect(result.error).not.toContain(outside)
    expect(logged.join('\n')).not.toContain(MARKER)
    expect(readdirSync(dir).sort()).toEqual(before)
    expect(readdirSync(home)).toEqual(['auth.json'])
    if (file !== 'AGENTS.md') expect(readFileSync(join(dir, 'AGENTS.md'), 'utf-8')).toBe(PLAIN['AGENTS.md'])
    expect(statSync(outside).mode & 0o777).toBe(0o644)
  })

  it.each(CASES)('cannot be switched on with %s as %s', (file, _what, make) => {
    place(file, make)
    expect(() => preflightCodexHome(home, dir, {}, 'seat', { profile: 'relay', agentName: NAME })).toThrow('it must be a plain file')
    expect(readdirSync(home)).toEqual(['auth.json'])
  })

  it.each(LINKS)('swapped to %s after the check: the reads refuse it themselves', (_what, make) => {
    place('CLAUDE.md', make)
    expect(() => syncCodexInstructions(dir, { profile: 'relay' })).toThrow()
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf-8')).toBe(PLAIN['AGENTS.md'])
    rmSync(join(dir, 'CLAUDE.md'))
    place('.mcp.json', make)
    expect(() => scaffoldAgentDir(NAME)).toThrow()
    expect(logged.join('\n')).not.toContain(MARKER)
    expect(existsSync(join(home, 'config.toml'))).toBe(false)
  })

  it('starts from plain files as before', async () => {
    const result = await startAgentProcess(NAME)
    expect(result.error ?? '').not.toContain('plain file')
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf-8')).toBe(PLAIN['CLAUDE.md'])
    expect(existsSync(join(home, 'config.toml'))).toBe(true)
  })

  it('starts without any of the files as before', async () => {
    for (const file of Object.keys(PLAIN)) rmSync(join(dir, file))
    const result = await startAgentProcess(NAME)
    expect(result.error ?? '').not.toContain('plain file')
    expect(existsSync(join(home, 'config.toml'))).toBe(true)
  })
})

// The two writers that run without a start: at the dashboard's boot and when the federation settings change.
describe('the CLAUDE.md writers outside a start', () => {
  const FOREIGN = 'node /Users/old-user/install/scripts/skill-lint.mjs'
  const TEXT = `# ${MARKER}\n${FOREIGN}\n`
  const other = agentDir('zz-other')
  const md = join(dir, 'CLAUDE.md')
  const WRITERS: [string, () => void, string][] = [
    ['the federation block', () => { ensureFederationClaudeMdSection() }, FEDERATION_BLOCK_BEGIN],
    ['the install path', () => { for (const name of [NAME, 'zz-other']) ensureProjectRootInClaudeMd(name) }, `node ${sandbox}/scripts/skill-lint.mjs`],
  ]
  const EACH = WRITERS.flatMap(([writer, run, written]) => LINKS.map(([what, make]) => [writer, what, run, written, make] as const))
  const refused = (run: () => void, written: string, make: (path: string) => void) => {
    place('CLAUDE.md', make)
    run()
    expect(readFileSync(outside, 'utf-8')).toBe(TEXT)
    // CLAUDE.md still is the link, or the other name, it was.
    expect(statSync(md).ino).toBe(statSync(outside).ino)
    expect(readdirSync(dir).filter(f => f !== 'CLAUDE.md' && statSync(join(dir, f)).isFile() && readFileSync(join(dir, f), 'utf-8').includes(MARKER))).toEqual([])
    const log = logged.join('\n')
    expect(log).toContain(md)
    expect(log).not.toContain(MARKER)
    expect(log).not.toContain(outside)
    // The agent beside it got its change.
    expect(readFileSync(join(other, 'CLAUDE.md'), 'utf-8')).toContain(written)
  }
  beforeEach(() => {
    writeFileSync(outside, TEXT)
    seedAgentConfig(other, 'zz-other', store, { engine: 'claude' })
    writeFileSync(join(other, 'CLAUDE.md'), `# Other\n${FOREIGN}\n`)
    writeFileSync(join(store, 'federation.json'), '{"enabled":true,"peers":[]}')
    _setFederationStoreDirForTest(store)
  })

  it.each(EACH)('%s leaves a closed agent alone when CLAUDE.md is %s', (_writer, _what, run, written, make) => refused(run, written, make))

  it.each(EACH)('%s does the same while the engine waits for the owner and CLAUDE.md is %s', (_writer, _what, run, written, make) => {
    rmSync(engineBoundaryPath(store))
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify(relay))
    refused(run, written, make)
  })

  it.each(EACH)('%s does the same while the engine store is unreadable and CLAUDE.md is %s', (_writer, _what, run, written, make) => {
    writeFileSync(engineBoundaryPath(store), '{')
    refused(run, written, make)
  })

  it.each(WRITERS)('%s is written into the plain file of a closed agent, and through the link of an open one, as before', (_writer, run, written) => {
    writeFileSync(md, TEXT)
    run()
    expect(readFileSync(md, 'utf-8')).toContain(written)
    for (const config of [{ ...relay, codexSandbox: 'full-access' }, { engine: 'claude' }]) {
      set(config)
      place('CLAUDE.md', LINKS[0][1])
      run()
      expect(readFileSync(md, 'utf-8')).toContain(written)
      expect(readFileSync(md, 'utf-8')).toContain(MARKER)
    }
  })
})

describe('every other agent keeps its links', () => {
  it('an open Codex agent', async () => {
    set({ ...relay, codexSandbox: 'full-access' })
    for (const file of ['CLAUDE.md', '.mcp.json']) place(file, LINKS[0][1])
    const result = await startAgentProcess(NAME)
    expect(result.error ?? '').not.toContain('plain file')
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf-8')).toContain(MARKER)
    expect(lstatSync(join(dir, 'CLAUDE.md')).isSymbolicLink()).toBe(true)
  })

  it('a Claude agent', () => {
    set({ engine: 'claude' })
    for (const file of ['CLAUDE.md', '.mcp.json']) place(file, LINKS[0][1])
    expect(() => scaffoldAgentDir(NAME)).not.toThrow()
    expect(lstatSync(join(dir, '.mcp.json')).isSymbolicLink()).toBe(true)
  })
})
