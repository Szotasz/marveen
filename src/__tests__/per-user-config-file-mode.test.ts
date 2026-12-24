import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, statSync, lstatSync, chmodSync, chownSync, symlinkSync, readdirSync, existsSync } from 'node:fs'
import type * as Fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// STAMPMODE1224: what the router writes into a per-user agent's own config dir, the agent can read; and a file it could
// not read never replaces the one it reads.
let SANDBOX = ''
let RUN_AS: string | null = 'svc-user'
/** What a test does to the two calls on the opened file (null: the real call), and the files that are the agent's own. */
const hooks: { chown: ((fd: number) => void) | null; gid: number | null; agents: string[] } = { chown: null, gid: null, agents: [] }
vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof Fs>()
  return {
    ...actual,
    fchownSync: (fd: number, uid: number, gid: number) => (hooks.chown ? hooks.chown(fd) : actual.fchownSync(fd, uid, gid)),
    fstatSync: ((fd: number, opts?: Fs.StatSyncOptions) => {
      const st = actual.fstatSync(fd, opts as undefined)
      if (hooks.gid !== null) st.gid = hooks.gid
      return st
    }) as typeof actual.fstatSync,
    lstatSync: ((path: string, opts?: Fs.StatSyncOptions) => {
      const st = actual.lstatSync(path, opts as undefined)
      if (hooks.agents.includes(path)) st.uid += 1
      return st
    }) as typeof actual.lstatSync,
  }
})
vi.mock('../notify.js', async (orig) => ({ ...(await orig<typeof import('../notify.js')>()), notifyChannel: async () => true }))
vi.mock('node:os', async (orig) => {
  const actual = await orig<typeof import('node:os')>()
  return { ...actual, homedir: () => join(SANDBOX, 'home') }
})
vi.mock('../web/agent-config.js', async (orig) => {
  const actual = await orig<typeof import('../web/agent-config.js')>()
  return { ...actual, agentDir: (name: string) => join(SANDBOX, 'agents', name), readAgentRunAsUser: () => RUN_AS }
})

const { fchownSync: chownOpened, fstatSync: statOpened } = await vi.importActual<typeof Fs>('node:fs')
const { writePerUserAgentFile } = await import('../web/atomic-write.js')
const {
  ensureIsolatedChannelConfigDir, isPerUserOwnConfigDir, stripHookKeysFromOwnConfigDir,
  stampProjectTrustForDir, stampFableOverageConsent, stampCustomApiKeyApproval,
} = await import('../web/agent-process.js')
const { setCodeModeCaveats } = await import('../web/code-mode-caveats.js')

const AGENT = 'svc'
const cfg = () => join(SANDBOX, 'agents', AGENT, '.claude-config')
const mode = (path: string) => statSync(path).mode & 0o777
/** A group of this process other than its first one, so an inherited group and a set one can differ (Linux). */
const OWN_GID = process.getgid!()
const GROUP = process.getgroups!().find((g) => g !== OWN_GID) ?? OWN_GID
/** A config dir as a per-user install has it: the agent's group has full rights on it. */
function groupDir(path: string, rights = 0o770): void {
  mkdirSync(path, { recursive: true })
  chownSync(path, -1, GROUP)
  chmodSync(path, rights)
}
/** Every entry under a dir with its rights and content: equal before and after means nothing was written. */
function snapshot(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name)
    if (e.isDirectory()) return [`${path}/`, ...snapshot(path)]
    return [e.isFile() ? `${path} ${mode(path).toString(8)} ${readFileSync(path, 'utf-8')}` : `${path} link`]
  }).sort()
}

const CONTENT = JSON.stringify({ kept: 1, oauthAccount: { organizationUuid: 'o' } })
/** The three launch stamps, as startAgentProcess calls them. */
const STAMPS: Array<[string, (path: string, perUser: boolean, ownDir: boolean) => boolean]> = [
  ['project trust', (p, u, own) => stampProjectTrustForDir(p, join(SANDBOX, 'agents', AGENT), null, u, own)],
  ['overage consent', (p, u, own) => stampFableOverageConsent(p, u, own)],
  ['API key approval', (p, u, own) => stampCustomApiKeyApproval(p, 'k'.repeat(30), u, own)],
]
/** Every way the write is refused: what is done to the config dir or to the calls on the opened file. */
const REFUSED: Array<[string, () => void]> = [
  ['the group may not write the dir', () => chmodSync(cfg(), 0o750)],
  ['the group may not list the dir', () => chmodSync(cfg(), 0o730)],
  ['the group may not enter the dir', () => chmodSync(cfg(), 0o760)],
  ['the router is not in the group', () => { hooks.chown = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) } }],
  ['the file did not get the group', () => { hooks.chown = () => {}; hooks.gid = GROUP + 1 }],
]

beforeEach(() => {
  SANDBOX = mkdtempSync(join(tmpdir(), 'per-user-mode-'))
  RUN_AS = 'svc-user'
  const shared = join(SANDBOX, 'home', '.claude')
  mkdirSync(join(shared, 'plugins'), { recursive: true })
  writeFileSync(join(shared, 'settings.json'), '{}')
  writeFileSync(join(shared, 'plugins', 'known_marketplaces.json'), '{"m":{}}')
  writeFileSync(join(shared, 'plugins', 'installed_plugins.json'), '{"plugins":{"p@m":[{"scope":"user"}]}}')
  writeFileSync(join(SANDBOX, 'home', '.claude.json'), '{"mcpServers":{}}')
  groupDir(cfg())
})
afterEach(() => {
  hooks.chown = null
  hooks.gid = null
  hooks.agents = []
  rmSync(SANDBOX, { recursive: true, force: true })
})

describe('writePerUserAgentFile (STAMPMODE1224)', () => {
  it.each([null, 0o600, 0o644, 0o666])('the file is the config dir\'s group\'s, exactly 0660 (the old one: %s)', (old) => {
    const path = join(cfg(), 'f.json')
    if (old !== null) { writeFileSync(path, 'old'); chmodSync(path, old) }
    writePerUserAgentFile(path, 'new')
    expect(readFileSync(path, 'utf-8')).toBe('new')
    expect(mode(path)).toBe(0o660)
    expect(statSync(path).gid).toBe(GROUP)
    expect(readdirSync(cfg())).toEqual(['f.json'])
  })

  /** The config dir has the router's own group, the agent's folder the shared one. */
  const inRoutersGroup = (rights: number): string => {
    groupDir(join(SANDBOX, 'agents', AGENT))
    chownSync(cfg(), -1, OWN_GID)
    chmodSync(cfg(), rights)
    writeFileSync(join(cfg(), 'f.json'), 'old')
    return join(cfg(), 'f.json')
  }

  it.skipIf(GROUP === OWN_GID).each([[0o775], [0o777]])('the router\'s own group, everyone may read the dir (%o): it throws, the old file stays', (rights) => {
    const path = inRoutersGroup(rights)
    const before = snapshot(cfg())
    expect(() => writePerUserAgentFile(path, 'new')).toThrow('not shared')
    expect(snapshot(cfg())).toEqual(before)
  })

  it.each([[0o770], [0o2770]])('the router\'s own group, closed to everyone else (%o): it writes for that group', (rights) => {
    const path = inRoutersGroup(rights)
    writePerUserAgentFile(path, 'new')
    expect(readFileSync(path, 'utf-8')).toBe('new')
    expect(mode(path)).toBe(0o660)
    expect(statSync(path).gid).toBe(OWN_GID)
  })

  it('the group is set while the file is still 0600', () => {
    const seen: number[] = []
    hooks.chown = (fd) => { seen.push(statOpened(fd).mode & 0o777); chownOpened(fd, -1, GROUP) }
    writePerUserAgentFile(join(cfg(), 'f.json'), 'new')
    expect(seen).toEqual([0o600])
  })

  it.each(REFUSED)('%s: it throws, the old file stays as it was, nothing is left behind', (_n, refuse) => {
    const path = join(cfg(), 'f.json')
    writeFileSync(path, 'old')
    chmodSync(path, 0o640)
    refuse()
    const before = snapshot(cfg())
    expect(() => writePerUserAgentFile(path, 'new')).toThrow()
    expect(snapshot(cfg())).toEqual(before)
  })

  it('the config dir, or the folder in it, is a link: nothing is written behind it', () => {
    const other = join(SANDBOX, 'other')
    groupDir(other)
    symlinkSync(other, join(cfg(), 'plugins'))
    expect(() => writePerUserAgentFile(join(cfg(), 'plugins', 'f.json'), 'new', cfg())).toThrow()
    rmSync(cfg(), { recursive: true })
    symlinkSync(other, cfg())
    expect(() => writePerUserAgentFile(join(cfg(), 'f.json'), 'new')).toThrow()
    expect(readdirSync(other)).toEqual([])
  })
})

describe('the launch stamps (STAMPMODE1224)', () => {
  const place = (dir: string) => { groupDir(dir); writeFileSync(join(dir, '.claude.json'), CONTENT, { mode: 0o600 }); return join(dir, '.claude.json') }
  const stamp = (step: (typeof STAMPS)[number][1], dir: string, path: string) => step(path, RUN_AS !== null, isPerUserOwnConfigDir(AGENT, dir))

  it.each(STAMPS)('%s: a per-user agent\'s own dir gets a file the agent can read', (_n, step) => {
    const path = place(cfg())
    expect(stamp(step, cfg(), path)).toBe(true)
    expect(mode(path)).toBe(0o660)
    expect(statSync(path).gid).toBe(GROUP)
  })

  it.each(STAMPS)('%s: a configured dir that is not the agent\'s own stays 0600', (_n, step) => {
    const dir = join(SANDBOX, 'configured'), path = place(dir)
    chmodSync(dir, 0o750)
    expect(stamp(step, dir, path)).toBe(true)
    expect(mode(dir)).toBe(0o750)
    expect(mode(path)).toBe(0o600)
  })

  it.each(STAMPS)('%s: a same-user agent stays 0600', (_n, step) => {
    RUN_AS = null
    const path = place(cfg())
    expect(stamp(step, cfg(), path)).toBe(true)
    expect(mode(path)).toBe(0o600)
  })

  it.each(STAMPS)('%s: a refused write is no stamp, and the file stays as it was', (_n, step) => {
    const path = place(cfg())
    chmodSync(cfg(), 0o750)
    const before = snapshot(cfg())
    expect(stamp(step, cfg(), path)).toBe(false)
    expect(snapshot(cfg())).toEqual(before)
  })

  it('no config dir (the shared ~/.claude.json) is never an own dir', () => {
    expect(isPerUserOwnConfigDir(AGENT, null)).toBe(false)
  })
})

describe('the other writes into the config dir (STAMPMODE1224)', () => {
  const FILES = ['settings.json', '.claude.json', '.marveen-mcp-inherited.json', 'plugins/known_marketplaces.json', 'plugins/installed_plugins.json']

  it('provisioning: every file of a per-user agent can be read by it, also when an older one was 0600', () => {
    writeFileSync(join(cfg(), 'settings.json'), '{"statusLine":"own"}', { mode: 0o600 })
    expect(ensureIsolatedChannelConfigDir(AGENT, null)).toBe(cfg())
    for (const file of FILES) {
      expect([file, mode(join(cfg(), file)), statSync(join(cfg(), file)).gid]).toEqual([file, 0o660, GROUP])
    }
    expect(JSON.parse(readFileSync(join(cfg(), 'settings.json'), 'utf-8')).statusLine).toBe('own')
  })

  it.each(REFUSED)('provisioning, %s: the launch goes on and the agent\'s files stay as they were', (_n, refuse) => {
    mkdirSync(join(cfg(), 'plugins'))
    for (const file of FILES) writeFileSync(join(cfg(), file), '{"own":1}', { mode: 0o660 })
    refuse()
    const before = snapshot(cfg())
    expect(ensureIsolatedChannelConfigDir(AGENT, null)).toBe(cfg())
    expect(snapshot(cfg())).toEqual(before)
  })

  it.each([['a new agent', false], ['an agent whose dirs an earlier launch made', true]])('provisioning, %s: its group can write the dirs too', (_n, old) => {
    rmSync(cfg(), { recursive: true })
    groupDir(join(cfg(), '..'))
    if (old) for (const dir of [cfg(), join(cfg(), 'plugins')]) groupDir(dir, 0o2755)
    ensureIsolatedChannelConfigDir(AGENT, null)
    for (const dir of [cfg(), join(cfg(), 'plugins')]) expect([dir, statSync(dir).mode & 0o7777, statSync(dir).gid]).toEqual([dir, 0o2770, GROUP])
    for (const file of FILES) expect([file, mode(join(cfg(), file)), statSync(join(cfg(), file)).gid]).toEqual([file, 0o660, GROUP])
  })

  describe('after an update, with nothing else to change in the files an earlier launch left', () => {
    /** Not the inherited-MCP record: only the router reads it. */
    const USED = FILES.filter((file) => file !== '.marveen-mcp-inherited.json')
    const launch = () => {
      ensureIsolatedChannelConfigDir(AGENT, null)
      for (const [, step] of STAMPS) step(join(cfg(), '.claude.json'), true, true)
    }
    const read = () => USED.map((file) => readFileSync(join(cfg(), file), 'utf-8'))
    const each = (what: (path: string) => void) => { for (const file of USED) what(join(cfg(), file)) }

    it.each([['the router\'s own group', OWN_GID, 0o600], ['the router\'s own group, with its rights', OWN_GID, 0o660],
      ['the dir\'s group, closed', GROUP, 0o600], ['the dir\'s group, read only', GROUP, 0o640]])('%s: the agent can use them', (_n, gid, rights) => {
      launch()
      each((path) => { chownSync(path, -1, gid); chmodSync(path, rights) })
      const text = read()
      launch()
      for (const file of USED) expect([file, mode(join(cfg(), file)), statSync(join(cfg(), file)).gid]).toEqual([file, 0o660, GROUP])
      expect(read()).toEqual(text)
    })

    it('files the agent can use already are not written again', () => {
      launch()
      const kept = ['.claude.json', 'plugins/installed_plugins.json'].map((file) => join(cfg(), file))
      const before = kept.map((path) => statSync(path).ino)
      launch()
      expect(kept.map((path) => statSync(path).ino)).toEqual(before)
    })

    it('the agent\'s own files keep their rights', () => {
      launch()
      const own = ['.claude.json', 'plugins/installed_plugins.json'].map((file) => join(cfg(), file))
      for (const path of own) chmodSync(path, 0o640)
      hooks.agents = own
      launch()
      expect(own.map(mode)).toEqual([0o640, 0o640])
    })

    it('a dir that is not shared: they stay as they were', () => {
      launch()
      each((path) => chmodSync(path, 0o600))
      chmodSync(cfg(), 0o750)
      const before = snapshot(cfg())
      launch()
      expect(snapshot(cfg())).toEqual(before)
    })
  })

  it('provisioning: a same-user agent\'s new files stay 0600, its dirs as they were', () => {
    RUN_AS = null
    chmodSync(cfg(), 0o755)
    ensureIsolatedChannelConfigDir(AGENT, null)
    for (const file of ['settings.json', '.claude.json', 'plugins/installed_plugins.json']) expect([file, mode(join(cfg(), file))]).toEqual([file, 0o600])
    expect(mode(cfg())).toBe(0o755)
  })

  it.each([['a per-user agent', 'svc-user', 0o660], ['a same-user agent', null, 0o600]] as const)('hook strip and Code Mode keys, %s', (_n, runAs, want) => {
    RUN_AS = runAs
    const settings = join(cfg(), 'settings.json'), dot = join(cfg(), '.claude.json')
    writeFileSync(settings, '{"hooks":{}}', { mode: 0o600 })
    writeFileSync(dot, CONTENT, { mode: 0o600 })
    expect(stripHookKeysFromOwnConfigDir(AGENT, cfg())).toBe(true)
    expect(setCodeModeCaveats(dot, true, { groupShared: runAs !== null })).toBe('written')
    expect([mode(settings), mode(dot)]).toEqual([want, want])
  })

  it('hook strip and Code Mode keys, a refused write: the files stay as they were', () => {
    const settings = join(cfg(), 'settings.json'), dot = join(cfg(), '.claude.json')
    writeFileSync(settings, '{"hooks":{}}', { mode: 0o600 })
    writeFileSync(dot, CONTENT, { mode: 0o600 })
    chmodSync(cfg(), 0o750)
    const before = snapshot(cfg())
    expect(stripHookKeysFromOwnConfigDir(AGENT, cfg())).toBe(false)
    expect(() => setCodeModeCaveats(dot, true, { groupShared: true })).toThrow()
    expect(snapshot(cfg())).toEqual(before)
    expect(existsSync(dot) && lstatSync(dot).isFile()).toBe(true)
  })
})
