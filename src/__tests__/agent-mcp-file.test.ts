// PERUSERMCPREAD1224: the one reader and writer of an agent's .mcp.json, and every caller of it, in a throwaway install.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import {
  chmodSync, chownSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import type * as Fs from 'node:fs'
import type * as Cp from 'node:child_process'
import type http from 'node:http'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { BoundaryRecord } from '../web/agent-engine-boundary.js'

const ROOT = vi.hoisted(() => {
  const { mkdtempSync, mkdirSync: mk } = require('node:fs') as typeof import('node:fs')
  const { join: j } = require('node:path') as typeof import('node:path')
  const root = mkdtempSync(j((require('node:os') as typeof import('node:os')).tmpdir(), 'agent-mcp-file-'))
  mk(j(root, 'home'))
  process.env.HOME = j(root, 'home')
  return root
})
/** What `id` says about the agent's OS user, and what a test does to the calls on the opened new file. */
const h = vi.hoisted(() => ({
  ids: null as { uid: number; gid: number } | null,
  chown: null as ((fd: number, uid: number, gid: number) => void) | null,
  stat: null as Partial<{ uid: number; gid: number; dev: number; ino: number }> | null,
  /** Runs once around the next open of a list, as another process that swaps a folder at that moment. */
  open: null as { before: () => void; after: () => void } | null,
  /** Runs once after the new file beside a list is made. */
  made: null as (() => void) | null,
  chowned: [] as number[][],
  warns: [] as string[],
  logins: [] as string[],
}))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: ROOT, STORE_DIR: join(ROOT, 'store') }))
vi.mock('../logger.js', async (orig) => {
  const real = (await orig<typeof import('../logger.js')>()).logger
  const warn = (obj: unknown, msg?: string) => { h.warns.push(`${JSON.stringify(obj, (_k, v) => (v instanceof Error ? v.message : v))} ${msg ?? ''}`) }
  return { logger: new Proxy(real, { get: (t, k) => (k === 'warn' ? warn : Reflect.get(t, k)) }) }
})
// Never the real vault: its master key may live in the Keychain of whoever runs the suite.
vi.mock('../web/vault.js', async (orig) => ({
  ...(await orig<typeof import('../web/vault.js')>()),
  listSecrets: () => [{ id: 'my-secret', label: 'x' }],
  getSecret: () => 'v',
  setSecret: () => undefined,
  deleteSecret: () => true,
}))
vi.mock('../web/vault-web-logins.js', async (orig) => ({ ...(await orig<typeof import('../web/vault-web-logins.js')>()), agentsWithWebLogins: () => h.logins }))
vi.mock('node:child_process', async (orig) => {
  const actual = await orig<typeof Cp>()
  const execFileSync = (file: string, args: string[], opts: object) => {
    if (file !== '/usr/bin/id') return actual.execFileSync(file, args, opts)
    if (h.ids === null) throw new Error('no such user')
    return `${args[0] === '-u' ? h.ids.uid : h.ids.gid}\n`
  }
  return { ...actual, execFileSync }
})
vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof Fs>()
  return {
    ...actual,
    fchownSync: (fd: number, uid: number, gid: number) => {
      h.chowned.push([uid, gid])
      if (h.chown) h.chown(fd, uid, gid)
      else actual.fchownSync(fd, uid, gid)
    },
    openSync: (path: string, flags: number, rights?: number) => {
      const swap = path.endsWith('.mcp.json') ? h.open : null
      if (!swap) {
        const fd = actual.openSync(path, flags, rights)
        const made = path.endsWith('.tmp') ? h.made : null
        if (made) { h.made = null; made() }
        return fd
      }
      h.open = null
      swap.before()
      const fd = actual.openSync(path, flags, rights)
      swap.after()
      return fd
    },
    fstatSync: ((fd: number) => Object.assign(actual.fstatSync(fd), h.stat ?? {})) as typeof actual.fstatSync,
  }
})

const { initDatabase } = await import('../db.js')
const { MAIN_AGENT_ID } = await import('../config.js')
const { checkAgentMcpWrite, isGuardedAgentFile, readAgentMcpFile, settleAgentMcpFile, writeAgentMcpFile } = await import('../web/agent-mcp-file.js')
const { engineBoundaryPath, writeEngineBoundaryRecord } = await import('../web/agent-engine-boundary.js')
const { tryHandleConnectors, writeConnectorIntoAgent } = await import('../web/routes/connectors.js')
const { tryHandleAgents } = await import('../web/routes/agents.js')
const { addBinding, removeBindingsForSecret, syncSecret, unsyncBinding } = await import('../web/vault-bindings.js')
const { syncAgentBrowserMcp, AGENT_BROWSER_MCP_NAME } = await import('../web/agent-browser.js')

const LIST = '.mcp.json'
const agents = join(ROOT, 'agents')
const own = (name: string) => join(agents, name)
const file = (name: string) => join(own(name), LIST)
const project = join(own('svc'), 'projects', 'p1')
const mode = (path: string) => statSync(path).mode & 0o777
const servers = (path: string) => (JSON.parse(readFileSync(path, 'utf-8')) as { mcpServers: Record<string, any> }).mcpServers
const ME = process.getuid!()
/** A group of this process other than its first one, so an inherited group and a set one can differ (Linux). */
const GROUP = process.getgroups!().find((g) => g !== process.getgid!()) ?? process.getgid!()
const OTHER_GROUP = process.getgroups!().find((g) => g !== GROUP) ?? GROUP
const SRV = 'srv'
const CONTENT = JSON.stringify({ mcpServers: { [SRV]: { command: 'c', env: { API_KEY: 'plain' } }, keep: { command: 'k' } } })

function folder(path: string, rights = 0o770, group = GROUP): void {
  mkdirSync(path, { recursive: true })
  chownSync(path, -1, group)
  chmodSync(path, rights)
}
/** An agent's folder with its list as a dashboard before this change left it: 0600, the dashboard's. */
function agent(name: string, runAsUser: string | null): void {
  folder(own(name))
  writeFileSync(join(own(name), 'CLAUDE.md'), `# ${name}\n`)
  writeFileSync(join(own(name), 'agent-config.json'), JSON.stringify(runAsUser ? { runAsUser } : {}))
  writeFileSync(file(name), CONTENT, { mode: 0o600 })
}
/** Swaps a folder for a link to `target`, and takes the new file along: the rename finds it there, so it would replace
 *  the target's list. Without that the rename fails by itself, and a missing recheck would go unseen. */
function swapForLink(dir: string, target: string): void {
  const moved = join(ROOT, 'outside', 'moved')
  renameSync(dir, moved)
  const made = readdirSync(moved).filter((name) => name.endsWith('.tmp'))
  expect(made).toHaveLength(1)
  renameSync(join(moved, made[0]), join(target, made[0]))
  symlinkSync(target, dir)
}
/** Every entry under a dir with its rights and content: equal before and after means nothing was written. */
function snapshot(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name)
    if (e.isDirectory()) return [`${path}/`, ...snapshot(path)]
    return [e.isFile() ? `${path} ${mode(path).toString(8)} ${readFileSync(path, 'utf-8')}` : `${path} link`]
  }).sort()
}
function asUid(uid: number): void { vi.spyOn(process, 'getuid').mockReturnValue(uid) }

beforeEach(() => {
  initDatabase(':memory:')
  for (const d of ['agents', 'store', 'outside']) rmSync(join(ROOT, d), { recursive: true, force: true })
  for (const d of ['agents', 'store', 'outside']) mkdirSync(join(ROOT, d))
  rmSync(join(ROOT, 'home', '.claude.json'), { force: true })
  h.ids = { uid: ME + 1000, gid: 4242 }
  h.chown = null
  h.stat = null
  h.open = null
  h.made = null
  h.logins = []
  agent('svc', 'svc-user')
  agent('plain', null)
  folder(join(own('svc'), 'projects'))
  folder(project)
  writeFileSync(join(project, LIST), CONTENT, { mode: 0o600 })
  h.chowned.length = 0
  h.warns.length = 0
})
afterEach(() => { vi.restoreAllMocks() })
afterAll(() => { rmSync(ROOT, { recursive: true, force: true }) })

/** Every place where nothing may be read or written, on the agent's own list. */
const BAD_FILE: Array<[string, () => void]> = [
  ['a link at the file', () => { writeFileSync(join(ROOT, 'outside', 'x'), CONTENT); rmSync(file('svc')); symlinkSync(join(ROOT, 'outside', 'x'), file('svc')) }],
  ['a dangling link at the file', () => { rmSync(file('svc')); symlinkSync(join(ROOT, 'outside', 'none'), file('svc')) }],
  ['a second name of the file', () => { linkSync(file('svc'), join(ROOT, 'outside', 'x')) }],
  ['a folder at the file', () => { rmSync(file('svc')); mkdirSync(file('svc')) }],
  ['a link at the agent\'s folder', () => { renameSync(own('svc'), join(ROOT, 'outside', 'svc')); symlinkSync(join(ROOT, 'outside', 'svc'), own('svc')) }],
  ['an OS user that does not exist', () => { h.ids = null }],
  ['an OS user with uid 0', () => { h.ids = { uid: 0, gid: 0 } }],
  ['a file of a third user', () => { asUid(ME + 2000) }],
]
/** Places where the file may be read, but the group is not the agent's way to it. */
const BAD_GROUP: Array<[string, () => void]> = [
  ['a sticky folder', () => { chmodSync(own('svc'), 0o1770) }],
  ['a folder its group may not write', () => { chmodSync(own('svc'), 0o750) }],
  ['a folder its group may not list', () => { chmodSync(own('svc'), 0o730) }],
  ['a folder its group may not enter', () => { chmodSync(own('svc'), 0o760) }],
  ['a dashboard outside the group', () => { h.chown = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) } }],
  ['a file that did not get the group', () => { h.chown = () => {}; h.stat = { gid: GROUP + 1 } }],
]

describe('an agent of the dashboard\'s own user, and every other file: as before', () => {
  it.each([['the agent\'s list', () => file('plain')], ['a file outside the agents', () => join(ROOT, 'outside', LIST)]])('%s is written 0600, nobody asks for a group', (_n, path) => {
    h.ids = null
    writeAgentMcpFile(path(), CONTENT)
    expect(mode(path())).toBe(0o600)
    expect(readFileSync(path(), 'utf-8')).toBe(CONTENT)
    expect(h.chowned).toEqual([])
  })
  it('its old rights go at a start, and only once', () => {
    chmodSync(file('plain'), 0o644)
    expect(settleAgentMcpFile(file('plain'))).toBe(true)
    expect(mode(file('plain'))).toBe(0o600)
    expect(settleAgentMcpFile(file('plain'))).toBe(false)
  })
})

describe('a per-user agent, the dashboard is a plain user', () => {
  it.each([['its list', () => file('svc')], ['a project\'s list', () => join(project, LIST)]])('%s: the folder\'s group may read it, nobody else and nobody may write', (_n, path) => {
    writeAgentMcpFile(path(), '{}')
    const st = lstatSync(path())
    expect([st.mode & 0o7777, st.gid, st.uid]).toEqual([0o640, GROUP, ME])
    expect(readFileSync(path(), 'utf-8')).toBe('{}')
    expect(settleAgentMcpFile(path())).toBe(false)
    expect(mode(path())).toBe(0o640)
  })
  it('a list that is not there yet is written, and reads as empty before', () => {
    rmSync(file('svc'))
    expect(readAgentMcpFile(file('svc'))).toEqual({})
    writeAgentMcpFile(file('svc'), '{}')
    expect(mode(file('svc'))).toBe(0o640)
  })
  it.each(BAD_FILE)('%s: no read, no write, no change at a start', (_n, make) => {
    make()
    const before = snapshot(ROOT)
    expect(() => readAgentMcpFile(file('svc'))).toThrow('svc')
    expect(() => checkAgentMcpWrite(file('svc'))).toThrow('svc')
    expect(() => writeAgentMcpFile(file('svc'), '{}')).toThrow('svc')
    expect(() => settleAgentMcpFile(file('svc'))).toThrow('svc')
    expect(snapshot(ROOT)).toEqual(before)
  })
  it.each(BAD_GROUP)('%s: no write, the old file stays', (_n, make) => {
    make()
    const before = snapshot(ROOT)
    expect(() => writeAgentMcpFile(file('svc'), '{}')).toThrow()
    expect(() => settleAgentMcpFile(file('svc'))).toThrow()
    expect(snapshot(ROOT)).toEqual(before)
  })
  it.each([
    ['the projects folder is a link', () => { renameSync(join(own('svc'), 'projects'), join(ROOT, 'outside', 'projects')); symlinkSync(join(ROOT, 'outside', 'projects'), join(own('svc'), 'projects')) }],
    ['the project folder is a link', () => { renameSync(project, join(ROOT, 'outside', 'p1')); symlinkSync(join(ROOT, 'outside', 'p1'), project) }],
  ])('%s: a project\'s list is neither read nor written', (_n, make) => {
    make()
    const before = snapshot(ROOT)
    expect(() => readAgentMcpFile(join(project, LIST))).toThrow('svc')
    expect(() => writeAgentMcpFile(join(project, LIST), '{}')).toThrow('svc')
    expect(snapshot(ROOT)).toEqual(before)
  })
  // A 002 umask makes such a folder: the agent is not in that group (groupIsShared, STAMPMODE1224).
  describe.skipIf(GROUP === process.getgid!())('the agent\'s folder has the dashboard\'s own group and is open to everyone', () => {
    beforeEach(() => { chownSync(agents, -1, GROUP); for (const d of [own('svc'), join(own('svc'), 'projects'), project]) folder(d, 0o775, process.getgid!()) })
    it.each([['its list', () => file('svc')], ['a project\'s list', () => join(project, LIST)]])('%s: refused before the first write, the old file stays', (_n, path) => {
      const before = snapshot(ROOT)
      for (const use of [() => checkAgentMcpWrite(path()), () => writeAgentMcpFile(path(), '{}'), () => settleAgentMcpFile(path())]) expect(use).toThrow('not shared with the agent\'s group')
      expect(snapshot(ROOT)).toEqual(before)
    })
    it('the editor saves nothing of the request', async () => {
      const r = await put({ mcpJson: '{"mcpServers":{}}', soulMd: 'new soul' })
      expect([r.status, existsSync(join(own('svc'), 'SOUL.md')), readFileSync(file('svc'), 'utf-8')]).toEqual([409, false, CONTENT])
    })
    it.each<[string, () => void]>([
      ['the agent\'s folder', () => folder(project, 0o770, process.getgid!())],
      ['the project\'s folder', () => { folder(own('svc'), 0o770, process.getgid!()); folder(join(own('svc'), 'projects'), 0o770, GROUP) }],
    ])('only %s is open to everyone: a project\'s list is refused before the first write', (_n, close) => {
      close()
      const before = snapshot(ROOT)
      for (const use of [checkAgentMcpWrite, (path: string) => writeAgentMcpFile(path, '{}')]) expect(() => use(join(project, LIST))).toThrow('not shared with the agent\'s group')
      expect(snapshot(ROOT)).toEqual(before)
    })
    it('closed to everyone else, somebody set it by hand for the agent: written', () => {
      folder(own('svc'), 0o770, process.getgid!())
      writeAgentMcpFile(file('svc'), '{}')
      expect([mode(file('svc')), lstatSync(file('svc')).gid]).toEqual([0o640, process.getgid!()])
    })
  })
  it.skipIf(OTHER_GROUP === GROUP)('a project folder of another group than the agent\'s folder: no write', () => {
    folder(project, 0o770, OTHER_GROUP)
    const before = snapshot(ROOT)
    expect(() => writeAgentMcpFile(join(project, LIST), '{}')).toThrow('svc')
    expect(snapshot(ROOT)).toEqual(before)
  })
})

describe('whose file it is, from the path', () => {
  it('a detour through another agent\'s folder is normalized first', () => {
    writeAgentMcpFile(`${agents}/plain/../svc/${LIST}`, '{}')
    expect(mode(file('svc'))).toBe(0o640)
  })
  it('a detour through a link goes where the name says, not where the link leads', () => {
    mkdirSync(join(ROOT, 'outside', 'deep'))
    symlinkSync(join(ROOT, 'outside', 'deep'), join(own('plain'), 'jump'))
    writeAgentMcpFile(`${agents}/plain/jump/../../svc/${LIST}`, '{}')
    expect(mode(file('svc'))).toBe(0o640)
    expect(existsSync(join(ROOT, 'outside', LIST))).toBe(false)
  })
  it('an external project that is a link into the agent\'s folder', () => {
    const ext = join(ROOT, 'outside', 'ext')
    symlinkSync(project, ext)
    writeAgentMcpFile(join(ext, LIST), '{}')
    expect(mode(join(project, LIST))).toBe(0o640)
    rmSync(join(project, LIST))
    symlinkSync(join(ROOT, 'home', 'x'), join(project, LIST))
    expect(() => readAgentMcpFile(join(ext, LIST))).toThrow('svc')
  })
})

describe('a per-user agent, the dashboard is root', () => {
  beforeEach(() => { asUid(0); h.ids = { uid: ME, gid: 4242 }; h.chown = () => {}; h.stat = { uid: ME, gid: 4242 } })
  it('the file goes to the agent\'s user, 0600, whatever the folder\'s group may do', () => {
    chmodSync(own('svc'), 0o1750)
    writeAgentMcpFile(file('svc'), '{}')
    expect(h.chowned).toEqual([[ME, 4242]])
    expect([mode(file('svc')), readFileSync(file('svc'), 'utf-8')]).toEqual([0o600, '{}'])
  })
  it.each([
    ['the owner was not set', () => { h.stat = { uid: 0, gid: 4242 } }],
    ['the group was not set', () => { h.stat = { uid: ME, gid: 0 } }],
    ['the OS user does not exist', () => { h.ids = null }],
    ['the OS user is uid 0', () => { h.ids = { uid: 0, gid: 0 } }],
  ])('%s: no write, the old file stays', (_n, make) => {
    make()
    const before = snapshot(ROOT)
    expect(() => writeAgentMcpFile(file('svc'), '{}')).toThrow()
    expect(snapshot(ROOT)).toEqual(before)
  })
  it('a folder swapped for a link while the file is made: nothing goes through the link', () => {
    const target = join(ROOT, 'outside', 'target')
    mkdirSync(target)
    writeFileSync(join(target, LIST), 'the list of another folder')
    h.chown = () => { swapForLink(own('svc'), target) }
    expect(() => writeAgentMcpFile(file('svc'), '{}')).toThrow('of agent svc')
    expect(readFileSync(join(target, LIST), 'utf-8')).toBe('the list of another folder')
    expect(readdirSync(target)).toEqual([LIST])
    expect(readFileSync(join(ROOT, 'outside', 'moved', LIST), 'utf-8')).toBe(CONTENT)
  })
})

describe('what is read is the file that was checked', () => {
  const MARK = 'MARKER7'
  const kept = join(ROOT, 'outside', 'kept')
  const other = join(ROOT, 'outside', 'other')
  const PLACES: Array<[string, string]> = [['a project\'s folder', project], ['the agent\'s folder', own('svc')]]
  const USES: Array<[string, (path: string) => unknown]> = [
    ['a read', (path) => readAgentMcpFile(path)],
    ['a start', (path) => settleAgentMcpFile(path)],
  ]
  beforeEach(() => {
    folder(other)
    writeFileSync(join(other, LIST), JSON.stringify({ mcpServers: { [SRV]: { command: MARK } } }), { mode: 0o600 })
  })
  const CASES = PLACES.flatMap(([place, dir]) => USES.flatMap(([use, act]) => [true, false].map((back) => ({ place, dir, use, act, back }))))
  it.each(CASES)('$place swapped for a link before the open, put back: $back, on $use: refused, nothing of the other file comes out', ({ dir, act, back }) => {
    const before = snapshot(ROOT)
    const putBack = () => { rmSync(dir); renameSync(kept, dir) }
    h.open = {
      before: () => { renameSync(dir, kept); symlinkSync(other, dir) },
      after: () => { if (back) putBack() },
    }
    let said = ''
    try { said = JSON.stringify(act(join(dir, LIST))) } catch (err) { said = `refused: ${(err as Error).message}` }
    expect(h.open).toBeNull()
    if (!back) putBack()
    expect(said).toMatch(/^refused: /)
    expect(said + h.warns.join()).not.toContain(MARK)
    expect(snapshot(ROOT)).toEqual(before)
  })
  it.each([
    ['of a third user', { uid: ME + 2000 }],
    ['on another disk', { dev: -1 }],
    ['with another number', { ino: -1 }],
  ])('an opened file %s is refused', (_n, stat) => {
    h.stat = stat
    expect(() => readAgentMcpFile(file('svc'))).toThrow(LIST)
    expect(() => settleAgentMcpFile(file('svc'))).toThrow(LIST)
    expect([mode(file('svc')), readFileSync(file('svc'), 'utf-8')]).toEqual([0o600, CONTENT])
  })
})

describe('at a start', () => {
  it('the dashboard\'s own 0600 file becomes one the agent can read, content unchanged', () => {
    expect(settleAgentMcpFile(file('svc'))).toBe(true)
    expect([mode(file('svc')), lstatSync(file('svc')).gid, readFileSync(file('svc'), 'utf-8')]).toEqual([0o640, GROUP, CONTENT])
  })
  it.each([[0o644, 0o640], [0o660, 0o640], [0o666, 0o640], [0o600, 0o600]])('the agent\'s own file %o -> %o', (from, to) => {
    chownSync(file('svc'), -1, GROUP)
    chmodSync(file('svc'), from)
    h.ids = { uid: ME, gid: 4242 }
    asUid(ME + 1000)
    expect(settleAgentMcpFile(file('svc'))).toBe(from !== to)
    expect(mode(file('svc'))).toBe(to)
    expect(h.chowned).toEqual([])
  })
  it.each([
    ['in a sticky folder', () => { chmodSync(own('svc'), 0o1770) }],
    ['when the dashboard is root', () => { asUid(0) }],
  ])('the agent\'s own file %s keeps no group right', (_n, make) => {
    chownSync(file('svc'), -1, GROUP)
    chmodSync(file('svc'), 0o644)
    h.ids = { uid: ME, gid: 4242 }
    asUid(ME + 1000)
    make()
    expect(settleAgentMcpFile(file('svc'))).toBe(true)
    expect(mode(file('svc'))).toBe(0o600)
  })
  it.skipIf(OTHER_GROUP === GROUP)('the agent\'s own file of another group keeps no group right', () => {
    chownSync(file('svc'), -1, OTHER_GROUP)
    chmodSync(file('svc'), 0o640)
    h.ids = { uid: ME, gid: 4242 }
    asUid(ME + 1000)
    expect(settleAgentMcpFile(file('svc'))).toBe(true)
    expect(mode(file('svc'))).toBe(0o600)
  })
  it('a file the agent will not be able to read loses its extra rights all the same', () => {
    chmodSync(file('svc'), 0o644)
    chmodSync(own('svc'), 0o750)
    expect(() => settleAgentMcpFile(file('svc'))).toThrow('svc')
    expect([mode(file('svc')), readFileSync(file('svc'), 'utf-8')]).toEqual([0o600, CONTENT])
  })
  it('no file: nothing to do', () => {
    rmSync(file('svc'))
    expect(settleAgentMcpFile(file('svc'))).toBe(false)
    expect(existsSync(file('svc'))).toBe(false)
  })
})

async function call(handler: (ctx: any) => Promise<boolean>, method: string, path: string, body: unknown = {}): Promise<{ status: number; body: any }> {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = {}
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) out.body = JSON.parse(c) } }
  expect(await handler({ req, res, path, method, url: new URL(`http://127.0.0.1:3420${path}`), auth: { kind: 'session' } })).toBe(true)
  return out
}
const VAULT_ID = 'my-secret'
function bind(...paths: string[]): void {
  addBinding({ vaultSecretId: VAULT_ID, envVar: 'API_KEY', targets: paths.map((mcpFilePath) => ({ mcpFilePath, serverName: SRV })) })
}
const put = (body: object) => call(tryHandleAgents as any, 'PUT', '/api/agents/svc', body)

/** Every writer of an agent's list outside the start: what it does to a good file, and what its caller is told about a bad one. */
const WRITERS: Array<[string, () => unknown, (path: string) => void, (said: any) => void]> = [
  ['the assignment of a connector', () => call(tryHandleConnectors as any, 'POST', `/api/connectors/${SRV}/assign`, { agents: ['svc'] }),
    (p) => expect(servers(p)[SRV]).toEqual(servers(file('plain'))[SRV]), (r) => { expect(r.status).toBe(409); expect(r.body.error).toContain('svc') }],
  ['taking a connector from the agent', () => call(tryHandleConnectors as any, 'POST', `/api/connectors/${SRV}/assign`, { agents: [], allAgents: ['svc'] }),
    (p) => expect(Object.keys(servers(p))).toEqual(['keep']), (r) => { expect(r.status).toBe(409); expect(r.body.error).toContain('svc') }],
  ['removing a connector everywhere', () => call(tryHandleConnectors as any, 'DELETE', `/api/connectors/${SRV}`),
    (p) => expect(Object.keys(servers(p))).toEqual(['keep']),
    // The other agents' lists still lose it.
    (r) => { expect(r.status).toBe(409); expect(r.body.error).toContain('svc'); expect(Object.keys(servers(file('plain')))).toEqual(['keep']) }],
  ['the editor', () => put({ mcpJson: '{"mcpServers":{}}', soulMd: 'new soul' }),
    (p) => expect(servers(p)).toEqual({}),
    (r) => { expect(r.status).toBe(409); expect(r.body.error).toContain('Nothing was saved'); expect(existsSync(join(own('svc'), 'SOUL.md'))).toBe(false) }],
  ['binding a key', () => { bind(file('svc')); return syncSecret(VAULT_ID) },
    (p) => expect(servers(p)[SRV].env.API_KEY).toContain(VAULT_ID), (r) => { expect(r.updated).toBe(0); expect(r.errors.join()).toContain('svc') }],
  ['taking a key binding back', () => { bind(file('svc')); return unsyncBinding(VAULT_ID, 'API_KEY') },
    (p) => expect(servers(p)[SRV].env ?? {}).not.toHaveProperty('API_KEY'), (r) => expect(r.join()).toContain('svc')],
  ['deleting a bound key', () => { bind(file('svc')); return removeBindingsForSecret(VAULT_ID) },
    (p) => expect(servers(p)[SRV].env ?? {}).not.toHaveProperty('API_KEY'), (r) => expect(r.join()).toContain('svc')],
  ['the agent browser\'s entry', () => { h.logins = ['svc']; return syncAgentBrowserMcp() },
    (p) => expect(servers(p)).toHaveProperty(AGENT_BROWSER_MCP_NAME), (r) => { expect(r).toEqual([]); expect(h.warns.join()).toContain('svc') }],
]
describe.each(WRITERS)('%s', (_n, run, written, refused) => {
  it('writes a list the agent can read', async () => {
    await run()
    written(file('svc'))
    expect([mode(file('svc')), lstatSync(file('svc')).gid]).toEqual([0o640, GROUP])
  })
  it.each([BAD_FILE[0], BAD_FILE[2], BAD_GROUP[0]])('%s: says so, and changes nothing there', async (_m, make) => {
    make()
    // The project's list is a good one: the removal of a connector rightly changes it.
    const kept = () => snapshot(own('svc')).filter((l) => !l.startsWith(project))
    const before = kept()
    refused(await run())
    expect(kept()).toEqual(before)
    // Where a link leads is never written and its content is never told.
    if (existsSync(join(ROOT, 'outside', 'x'))) expect(readFileSync(join(ROOT, 'outside', 'x'), 'utf-8')).toBe(CONTENT)
  })
})

describe('the rest of what the callers promise', () => {
  it('one agent that cannot be written does not stop the others', async () => {
    agent('ok2', null)
    writeFileSync(file('ok2'), '{}')
    chmodSync(own('svc'), 0o1770)
    const r = await call(tryHandleConnectors as any, 'POST', `/api/connectors/${SRV}/assign`, { agents: ['svc', 'ok2'] })
    expect([r.status, Object.keys(servers(file('ok2')))]).toEqual([409, [SRV]])
  })
  it('removing a connector and binding a key reach the project lists too', async () => {
    bind(join(project, LIST))
    expect(syncSecret(VAULT_ID)).toEqual({ updated: 1, errors: [] })
    expect(mode(join(project, LIST))).toBe(0o640)
    expect((await call(tryHandleConnectors as any, 'DELETE', `/api/connectors/${SRV}`)).status).toBe(200)
    expect(Object.keys(servers(join(project, LIST)))).toEqual(['keep'])
    expect(mode(join(project, LIST))).toBe(0o640)
  })
  it('the vault routes tell what stayed bound', async () => {
    chmodSync(own('svc'), 0o1770)
    bind(file('svc'))
    const one = await call(tryHandleConnectors as any, 'DELETE', `/api/vault/bindings/${VAULT_ID}/API_KEY`)
    expect(one.body.errors.join()).toContain('svc')
    bind(file('svc'))
    const all = await call(tryHandleConnectors as any, 'DELETE', `/api/vault/${VAULT_ID}`)
    expect(all.body.errors.join()).toContain('svc')
  })
  it('the created agent\'s connector goes through the same writer', () => {
    writeConnectorIntoAgent('svc', 'new', { command: 'n' })
    expect(mode(file('svc'))).toBe(0o640)
    chmodSync(own('svc'), 0o1770)
    expect(() => writeConnectorIntoAgent('svc', 'new', { command: 'n' })).toThrow('svc')
  })
  it('the owner\'s own ~/.claude.json stays 0600', () => {
    const mine = join(ROOT, 'home', '.claude.json')
    writeFileSync(mine, CONTENT, { mode: 0o600 })
    bind(mine)
    expect(syncSecret(VAULT_ID).updated).toBe(1)
    expect(mode(mine)).toBe(0o600)
    expect(h.chowned).toEqual([])
  })
})

/** Every writer again, for the agent in the Codex box: the same places are refused, and the file stays the dashboard's own. */
describe('an agent in the Codex box', () => {
  const MARK = 'MARKER9'
  const elsewhere = join(ROOT, 'outside', 'x')
  const MARKED = JSON.stringify({ mcpServers: { [SRV]: { command: MARK, env: { API_KEY: MARK } }, keep: { command: MARK } } })
  /** How the agent runs, by the owner's store; its own agent-config.json says nothing of it. */
  const runs = (name: string, record: Partial<BoundaryRecord>) => {
    writeFileSync(join(own(name), 'agent-config.json'), '{}')
    writeEngineBoundaryRecord(name, { engine: 'codex', codexConfigDir: join(ROOT, 'home', 'codex'), codexIdentity: 'seat', codexSandbox: 'relay', origin: 'api', ...record })
  }
  const spoilStore = () => { writeFileSync(engineBoundaryPath(join(ROOT, 'store')), 'not json') }
  const PLANTED: Array<[string, (path: string) => void]> = [
    ['a link at the file', (path) => { writeFileSync(elsewhere, MARKED, { mode: 0o600 }); rmSync(path); symlinkSync(elsewhere, path) }],
    ['a second name of another file', (path) => { writeFileSync(elsewhere, MARKED, { mode: 0o600 }); rmSync(path); linkSync(elsewhere, path) }],
  ]
  /** No folder, answer or log line has the marker; only the file it was put in, by whatever names that has. */
  const nothingCameOut = (path: string, said: unknown) => {
    expect(JSON.stringify(said ?? null) + h.warns.join()).not.toContain(MARK)
    expect(readFileSync(elsewhere, 'utf-8')).toBe(MARKED)
    expect(snapshot(agents).filter((l) => l.includes(MARK) && !l.startsWith(`${path} `))).toEqual([])
    const st = lstatSync(path)
    expect(st.isSymbolicLink() || st.nlink === 2).toBe(true)
  }
  beforeEach(() => { h.ids = null; runs('svc', {}) })

  describe.each(WRITERS)('%s', (_n, run, written, refused) => {
    it('writes the list as before: 0600, nobody asks for a group or an owner', async () => {
      chmodSync(own('svc'), 0o1700)
      await run()
      written(file('svc'))
      expect([mode(file('svc')), lstatSync(file('svc')).uid, h.chowned]).toEqual([0o600, ME, []])
    })
    it.each(PLANTED)('%s: says so, nothing of the other file comes out', async (_m, plant) => {
      plant(file('svc'))
      const said = await run()
      refused(said)
      nothingCameOut(file('svc'), said)
    })
  })

  describe.each<[string, () => unknown]>([
    ['removing a connector', () => call(tryHandleConnectors as any, 'DELETE', `/api/connectors/${SRV}`)],
    ['binding a key', () => { bind(join(project, LIST)); return syncSecret(VAULT_ID) }],
    ['taking a key binding back', () => { bind(join(project, LIST)); return unsyncBinding(VAULT_ID, 'API_KEY') }],
    ['deleting a bound key', () => { bind(join(project, LIST)); return removeBindingsForSecret(VAULT_ID) }],
  ])('a project\'s list, %s', (_n, run) => {
    it('a good one is written, 0600', async () => {
      await run()
      expect([mode(join(project, LIST)), readFileSync(join(project, LIST), 'utf-8') === CONTENT]).toEqual([0o600, false])
    })
    it.each(PLANTED)('%s: refused by name', async (_m, plant) => {
      plant(join(project, LIST))
      const said = await run()
      expect(JSON.stringify(said)).toContain(`${join(project, LIST)} of agent svc`)
      nothingCameOut(join(project, LIST), said)
    })
    it.each([['the projects folder', join(own('svc'), 'projects')], ['the project\'s folder', project]])('%s is a link: refused', async (_m, dir) => {
      renameSync(dir, join(ROOT, 'outside', 'moved'))
      symlinkSync(join(ROOT, 'outside', 'moved'), dir)
      const before = snapshot(join(ROOT, 'outside'))
      expect(JSON.stringify(await run())).toContain('of agent svc')
      expect(snapshot(join(ROOT, 'outside'))).toEqual(before)
    })
  })

  it('a folder swapped for a link while the file is made: nothing goes through the link', () => {
    const target = join(ROOT, 'outside', 'target')
    mkdirSync(target)
    writeFileSync(join(target, LIST), MARKED)
    h.made = () => { swapForLink(project, target) }
    expect(() => writeAgentMcpFile(join(project, LIST), '{}')).toThrow('of agent svc')
    expect(h.made).toBeNull()
    expect(readFileSync(join(target, LIST), 'utf-8')).toBe(MARKED)
    expect(readdirSync(target)).toEqual([LIST])
  })
  it('a folder swapped for a link around the read: nothing of the other file comes out', () => {
    const other = join(ROOT, 'outside', 'other'), kept = join(ROOT, 'outside', 'kept')
    mkdirSync(other)
    writeFileSync(join(other, LIST), MARKED)
    h.open = {
      before: () => { renameSync(project, kept); symlinkSync(other, project) },
      after: () => { rmSync(project); renameSync(kept, project) },
    }
    expect(() => readAgentMcpFile(join(project, LIST))).toThrow('cannot be read')
    expect(h.warns.join()).toContain('another file was opened')
    expect(h.warns.join()).not.toContain(MARK)
  })
  it('a dashboard that is root keeps the file its own', () => {
    asUid(0)
    writeAgentMcpFile(file('svc'), '{}')
    expect([mode(file('svc')), readFileSync(file('svc'), 'utf-8'), h.chowned]).toEqual([0o600, '{}', []])
  })
  it('a plain file of an earlier dashboard user is no reason to refuse', () => {
    asUid(ME + 2000)
    expect(Object.keys(readAgentMcpFile(file('svc')))).toEqual(['mcpServers'])
    writeAgentMcpFile(file('svc'), '{}')
    expect(mode(file('svc'))).toBe(0o600)
  })
  it('at a start: the old rights go, and only once; no file, nothing to do; a planted one stays as it is', () => {
    chmodSync(file('svc'), 0o644)
    expect(settleAgentMcpFile(file('svc'))).toBe(true)
    expect([mode(file('svc')), settleAgentMcpFile(file('svc'))]).toEqual([0o600, false])
    rmSync(file('svc'))
    expect(settleAgentMcpFile(file('svc'))).toBe(false)
    writeFileSync(file('svc'), CONTENT)
    PLANTED[1][1](file('svc'))
    chmodSync(elsewhere, 0o640)
    expect(() => settleAgentMcpFile(file('svc'))).toThrow('of agent svc')
    expect(mode(elsewhere)).toBe(0o640)
  })
  it('the browser entry: the left-out agent is named, the others get theirs', async () => {
    PLANTED[0][1](file('svc'))
    h.logins = ['svc', 'plain']
    const notSaved: string[] = []
    expect(await syncAgentBrowserMcp(notSaved)).toEqual(['plain'])
    expect(notSaved).toEqual([expect.stringContaining('of agent svc')])
    expect(servers(file('plain'))).toHaveProperty(AGENT_BROWSER_MCP_NAME)
  })

  describe('who counts as boxed', () => {
    const removeAll = () => call(tryHandleConnectors as any, 'DELETE', `/api/connectors/${SRV}`)
    it('the owner\'s store says it, never the agent\'s own file', () => {
      writeFileSync(join(own('svc'), 'agent-config.json'), JSON.stringify({ engine: 'codex', codexSandbox: 'full-access' }))
      expect(isGuardedAgentFile(file('svc'))).toBe(true)
      runs('svc', { codexSandbox: 'full-access', pending: ['codexSandbox'] })
      expect(isGuardedAgentFile(file('svc'))).toBe(true)
      runs('svc', { codexSandbox: 'nonsense' as never })
      expect(isGuardedAgentFile(file('svc'))).toBe(true)
    })
    it.each<[string, () => void]>([
      ['an open Codex agent', () => runs('svc', { codexSandbox: 'full-access' })],
      ['a Claude agent', () => { runs('svc', { engine: 'claude', codexConfigDir: undefined, codexIdentity: undefined, codexSandbox: undefined }) }],
      ['a Claude agent without a record', () => { writeEngineBoundaryRecord('svc', null) }],
    ])('%s: as before, link or not', async (_n, make) => {
      make()
      expect(isGuardedAgentFile(file('svc'))).toBe(false)
      chmodSync(file('svc'), 0o640)
      expect((await removeAll()).body).toEqual({ ok: true, removed: 3 })
      expect([mode(file('svc')), readFileSync(file('svc'), 'utf-8')]).toEqual([0o640, JSON.stringify({ mcpServers: { keep: { command: 'k' } } }, null, 2)])
      PLANTED[0][1](file('svc'))
      writeConnectorIntoAgent('svc', 'new', { command: 'n' })
      expect([lstatSync(file('svc')).isFile(), mode(file('svc')), Object.keys(servers(file('svc')))]).toEqual([true, 0o600, [SRV, 'keep', 'new']])
    })
    it('never the main agent, also with a store that cannot be read', () => {
      agent(MAIN_AGENT_ID, null)
      spoilStore()
      expect([isGuardedAgentFile(file('plain')), isGuardedAgentFile(file(MAIN_AGENT_ID))]).toEqual([true, false])
      PLANTED[0][1](file(MAIN_AGENT_ID))
      writeAgentMcpFile(file(MAIN_AGENT_ID), CONTENT)
      expect([lstatSync(file(MAIN_AGENT_ID)).isFile(), mode(file(MAIN_AGENT_ID)), readFileSync(elsewhere, 'utf-8')]).toEqual([true, 0o600, MARKED])
    })
    it('a store that cannot be read: every other agent counts as boxed, and the ones with a plain file go on', async () => {
      spoilStore()
      PLANTED[0][1](file('plain'))
      const r = await removeAll()
      expect([r.status, r.body.removed]).toEqual([409, 2])
      expect(r.body.error).toContain('of agent plain')
      expect(r.body.error).not.toContain('of agent svc')
      nothingCameOut(file('plain'), r.body)
      expect([Object.keys(servers(file('svc'))), mode(file('svc'))]).toEqual([['keep'], 0o600])
    })
  })
})

// A writer that goes around the shared one writes a list a per-user agent cannot read, and follows a link in its folder.
describe('no other writer of an agent\'s list', () => {
  const SRC = join(__dirname, '..')
  const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === '__tests__' ? [] : sources(join(dir, e.name))) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [])
  const using = (re: RegExp) => sources(SRC).filter((f) => re.test(readFileSync(f, 'utf-8'))).map((f) => f.slice(SRC.length + 1)).sort()
  it('the plain writer and the plain narrowing are used only by the shared file, and by the two workers in their own homes', () => {
    expect(using(/\bwriteMcpJsonFile\(/)).toEqual(['heartbeat.ts', 'web/agent-mcp-file.ts', 'web/agent-worker.ts', 'web/atomic-write.ts'])
    expect(using(/\btightenMcpJsonMode\(/)).toEqual(['web/agent-mcp-file.ts', 'web/atomic-write.ts'])
  })
  it('no file writes a list directly', () => {
    const direct = /(?:[wW]riteFileSync|renameSync|copyFileSync)\((?:mcpJsonPath|mcpPath|mcpJson|agentMcp|projMcp|target\.mcpFilePath|join\((?:[^()]|\([^()]*\))*'\.mcp\.json'\))/
    const found = sources(SRC).flatMap((f) => readFileSync(f, 'utf-8').split('\n').filter((l) => direct.test(l)).map((l) => `${f.slice(SRC.length + 1)}: ${l.trim()}`))
    // The connector removal keeps the own mode of a file that is no guarded agent's.
    expect(found).toEqual(['web/routes/connectors.ts: else atomicWriteFileSync(mcpPath, JSON.stringify(parsed, null, 2), { mode: statSync(mcpPath).mode & 0o777 })'])
  })
  it('both starts settle the file, and the start\'s writers use the shared pair', () => {
    const src = readFileSync(join(SRC, 'web/agent-process.ts'), 'utf-8')
    expect(src.match(/\bsettleMcpFileAtStart\(name\)/g)).toHaveLength(2)
    expect(src.match(/\breadAgentMcpFile\(mcpJsonPath\)/g)).toHaveLength(3)
    expect(src.match(/\bwriteAgentMcpFile\(mcpJsonPath, /g)).toHaveLength(3)
  })
})
