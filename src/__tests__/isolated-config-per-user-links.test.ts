import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { linkSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, lstatSync, chmodSync, symlinkSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// AGENTCFGLINK1224: in a per-user agent's config dir the router works on that agent's own regular files only.
let SANDBOX = ''
let RUN_AS: string | null = 'svc-user'
vi.mock('node:os', async (orig) => {
  const actual = await orig<typeof import('node:os')>()
  return { ...actual, homedir: () => join(SANDBOX, 'home') }
})
vi.mock('../web/agent-config.js', async (orig) => {
  const actual = await orig<typeof import('../web/agent-config.js')>()
  return { ...actual, agentDir: (name: string) => join(SANDBOX, 'agents', name), readAgentRunAsUser: () => RUN_AS }
})

const { logger } = await import('../logger.js')
const { ensureIsolatedChannelConfigDir, INHERITED_MCP_FILE } = await import('../web/agent-process.js')

const AGENT = 'svc'
const cfg = () => join(SANDBOX, 'agents', AGENT, '.claude-config')
const other = (name: string) => join(SANDBOX, 'other', name)
const MARK = 'only-in-the-other-file'
const isLink = (path: string) => lstatSync(path).isSymbolicLink()
/** Every regular file of the agent's own dir; the links to the shared dir are not followed. */
function ownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? ownFiles(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : [])
}
const provision = () => expect(ensureIsolatedChannelConfigDir(AGENT, null)).toBe(cfg())

beforeEach(() => {
  SANDBOX = mkdtempSync(join(tmpdir(), 'cfglink-'))
  RUN_AS = 'svc-user'
  const shared = join(SANDBOX, 'home', '.claude')
  mkdirSync(join(shared, 'plugins'), { recursive: true })
  mkdirSync(join(SANDBOX, 'other'))
  mkdirSync(cfg(), { recursive: true })
  chmodSync(cfg(), 0o770)
  writeFileSync(join(shared, 'settings.json'), '{}')
  writeFileSync(join(shared, 'plugins', 'known_marketplaces.json'), '{"m":{}}')
  writeFileSync(join(shared, 'plugins', 'installed_plugins.json'), '{"plugins":{}}')
  writeFileSync(join(SANDBOX, 'home', '.claude.json'), '{"hasCompletedOnboarding":true}')
})
afterEach(() => { vi.restoreAllMocks(); rmSync(SANDBOX, { recursive: true, force: true }) })

describe('a per-user agent config dir is never read or written through a link (AGENTCFGLINK1224)', () => {
  const READ: Array<[string, unknown]> = [
    ['.claude.json', { [MARK]: 1 }],
    ['settings.json', { [MARK]: 1 }],
    ['plugins/installed_plugins.json', { plugins: { [MARK]: [{ scope: 'user' }] } }],
    [INHERITED_MCP_FILE, { servers: [MARK] }],
  ]
  it.each(READ)('%s: the linked file is not read, and it is left as it was', (entry, content) => {
    const target = other('read.json')
    writeFileSync(target, JSON.stringify(content))
    mkdirSync(join(cfg(), 'plugins'), { recursive: true })
    symlinkSync(target, join(cfg(), entry))
    provision()
    expect(existsSync(join(cfg(), entry)) && isLink(join(cfg(), entry))).toBe(false)
    expect(ownFiles(cfg()).filter((f) => readFileSync(f, 'utf-8').includes(MARK))).toEqual([])
    expect(readFileSync(target, 'utf-8')).toBe(JSON.stringify(content))
  })

  it.each(READ)('%s: a link that is back right after it was dropped is not read either', (entry, content) => {
    const target = other('read.json'), own = join(cfg(), entry)
    writeFileSync(target, JSON.stringify(content))
    mkdirSync(join(cfg(), 'plugins'), { recursive: true })
    symlinkSync(target, own)
    let back = 0
    vi.spyOn(logger, 'warn').mockImplementation(((o: { path?: string }) => {
      if (o?.path === own && !existsSync(own)) { symlinkSync(target, own); back++ }
    }) as never)
    provision()
    expect(back).toBe(1)
    expect(ownFiles(cfg()).filter((f) => readFileSync(f, 'utf-8').includes(MARK))).toEqual([])
    expect(readFileSync(target, 'utf-8')).toBe(JSON.stringify(content))
  })

  it('a second name of another file is not read', () => {
    writeFileSync(other('hard.json'), JSON.stringify({ [MARK]: 1 }))
    linkSync(other('hard.json'), join(cfg(), 'settings.json'))
    provision()
    expect(readFileSync(join(cfg(), 'settings.json'), 'utf-8')).not.toContain(MARK)
    expect(readFileSync(other('hard.json'), 'utf-8')).toContain(MARK)
  })

  it('known_marketplaces.json: the linked file is not written', () => {
    const target = other('write.json')
    writeFileSync(target, MARK)
    mkdirSync(join(cfg(), 'plugins'))
    symlinkSync(target, join(cfg(), 'plugins', 'known_marketplaces.json'))
    provision()
    expect(readFileSync(target, 'utf-8')).toBe(MARK)
    expect(isLink(join(cfg(), 'plugins', 'known_marketplaces.json'))).toBe(false)
    expect(readFileSync(join(cfg(), 'plugins', 'known_marketplaces.json'), 'utf-8')).toBe('{"m":{}}')
  })

  it('the writer\'s own temporary name: a link standing there is not written through', () => {
    const target = other('tmp.json')
    writeFileSync(target, MARK)
    symlinkSync(target, join(cfg(), `settings.json.tmp-${process.pid}`))
    provision()
    expect(readFileSync(target, 'utf-8')).toBe(MARK)
    expect(isLink(join(cfg(), 'settings.json'))).toBe(false)
  })

  it('plugins as a link: nothing is written into the folder it points to', () => {
    symlinkSync(join(SANDBOX, 'other'), join(cfg(), 'plugins'))
    provision()
    expect(readdirSync(join(SANDBOX, 'other'))).toEqual([])
    expect(isLink(join(cfg(), 'plugins'))).toBe(false)
  })

  it('the config dir itself as a link: nothing is written into the folder it points to', () => {
    rmSync(cfg(), { recursive: true })
    symlinkSync(join(SANDBOX, 'other'), cfg())
    provision()
    expect(readdirSync(join(SANDBOX, 'other'))).toEqual([])
    expect(isLink(cfg())).toBe(false)
  })

  it('the agent\'s own real files are kept, and the links to the shared dir stay', () => {
    writeFileSync(join(SANDBOX, 'home', '.claude', 'CLAUDE.md'), 'shared')
    writeFileSync(join(cfg(), '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, own: 1 }))
    writeFileSync(join(cfg(), 'settings.json'), JSON.stringify({ statusLine: 'own' }))
    provision()
    provision()
    expect(JSON.parse(readFileSync(join(cfg(), '.claude.json'), 'utf-8')).own).toBe(1)
    expect(JSON.parse(readFileSync(join(cfg(), 'settings.json'), 'utf-8')).statusLine).toBe('own')
    expect(isLink(join(cfg(), 'CLAUDE.md'))).toBe(true)
  })

  it('a same-user agent keeps what it had: its linked settings.json is still read', () => {
    RUN_AS = null
    const target = other('dotfiles.json')
    writeFileSync(target, JSON.stringify({ statusLine: 'mine' }))
    symlinkSync(target, join(cfg(), 'settings.json'))
    provision()
    expect(JSON.parse(readFileSync(join(cfg(), 'settings.json'), 'utf-8')).statusLine).toBe('mine')
  })
})
