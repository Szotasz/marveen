import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, renameSync, statSync, lstatSync, chmodSync, chownSync, symlinkSync } from 'node:fs'
import type * as Fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// STAMPMODE1224: which dir of a per-user agent the router shares with the agent's group, and which one it leaves alone.
type Hooks = {
  chown: ((fd: number, uid: number, gid: number) => void) | null
  chmod: ((fd: number, mode: number) => void) | null
  uid: number | null
  afterMkdir: ((path: string) => void) | null
  afterReaddir: (() => void) | null
  looseUmask: boolean
}
const hooks: Hooks = { chown: null, chmod: null, uid: null, afterMkdir: null, afterReaddir: null, looseUmask: false }
vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof Fs>()
  return {
    ...actual,
    fchownSync: (fd: number, uid: number, gid: number) => (hooks.chown ?? actual.fchownSync)(fd, uid, gid),
    fchmodSync: (fd: number, mode: number) => (hooks.chmod ?? actual.fchmodSync)(fd, mode),
    fstatSync: ((fd: number, opts?: Fs.StatSyncOptions) => {
      const st = actual.fstatSync(fd, opts as undefined)
      if (hooks.uid !== null) st.uid = hooks.uid
      return st
    }) as typeof actual.fstatSync,
    mkdirSync: ((path: string, opts?: Fs.MakeDirectoryOptions) => {
      const made = actual.mkdirSync(path, opts)
      if (opts?.recursive) return made
      // a worker cannot set its umask: the rights a 0002 one leaves are put on by hand
      if (hooks.looseUmask) actual.chmodSync(path, (Number(opts?.mode ?? 0o777) & ~0o002) | (actual.statSync(path).mode & 0o2000))
      hooks.afterMkdir?.(path)
      return made
    }) as typeof actual.mkdirSync,
    readdirSync: ((path: string, opts?: undefined) => {
      const entries = actual.readdirSync(path, opts)
      hooks.afterReaddir?.()
      return entries
    }) as unknown as typeof actual.readdirSync,
  }
})
const notices: string[] = []
vi.mock('../notify.js', () => ({ notifyChannel: async (text: string) => { notices.push(text); return true } }))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))

const real = await vi.importActual<typeof Fs>('node:fs')
const { readyPerUserDir, resetPerUserDirAlerts } = await import('../web/per-user-config-dir.js')

const OWN_GID = process.getgid!()
/** Groups of this process that are not its first one: the agent's shared group, and one somebody set by hand. */
const [GROUP = OWN_GID, THIRD = OWN_GID] = process.getgroups!().filter((g) => g !== OWN_GID)
const rights = (path: string) => { const st = statSync(path); return `${st.gid} ${(st.mode & 0o7777).toString(8)}` }
const SHARED = `${GROUP} 2770`

let SANDBOX = ''
const parent = () => join(SANDBOX, 'svc')
const cfg = () => join(parent(), '.claude-config')
function dir(path: string, gid: number, mode: number): void {
  mkdirSync(path, { recursive: true })
  chownSync(path, -1, gid)
  chmodSync(path, mode)
}
const ready = () => readyPerUserDir('svc', cfg())

beforeEach(() => {
  SANDBOX = mkdtempSync(join(tmpdir(), 'per-user-dir-'))
  dir(parent(), GROUP, 0o770)
  notices.length = 0
  resetPerUserDirAlerts()
})
afterEach(() => {
  Object.assign(hooks, { chown: null, chmod: null, uid: null, afterMkdir: null, afterReaddir: null, looseUmask: false })
  rmSync(SANDBOX, { recursive: true, force: true })
})

describe('shared with the agent\'s group', () => {
  it.each([['without', 0o770], ['with', 0o2770]])('a new dir, the parent %s the setgid bit', (_n, mode) => {
    chmodSync(parent(), mode)
    expect(ready()).toBe(true)
    expect(rights(cfg())).toBe(SHARED)
    expect(notices).toEqual([])
  })

  it('a new dir under a setgid parent and a 0002 umask is not readable by everyone', () => {
    chmodSync(parent(), 0o2770)
    hooks.looseUmask = true
    expect(ready()).toBe(true)
    expect(rights(cfg())).toBe(SHARED)
  })

  it.each([
    ['the parent\'s group, without the write right', GROUP, 0o2755],
    ['the parent\'s group, 0750', GROUP, 0o750],
    ['the router\'s own group, readable by everyone', OWN_GID, 0o755],
    ['the router\'s own group with full rights, readable by everyone', OWN_GID, 0o775],
    ['the same, writable by everyone', OWN_GID, 0o777],
  ])('the router\'s dir from an earlier launch, %s; the files in it keep their rights', (_n, gid, mode) => {
    dir(cfg(), gid, mode)
    writeFileSync(join(cfg(), 'f.json'), 'x', { mode: 0o600 })
    expect(ready()).toBe(true)
    expect(rights(cfg())).toBe(SHARED)
    expect(statSync(join(cfg(), 'f.json')).mode & 0o777).toBe(0o600)
    expect(notices).toEqual([])
  })

  it('no group has the write right before the dir has its own group', () => {
    dir(cfg(), OWN_GID, 0o775)
    const seen: number[] = []
    hooks.chown = (fd, uid, gid) => { seen.push(real.fstatSync(fd).mode & 0o020); real.fchownSync(fd, uid, gid) }
    expect(ready()).toBe(true)
    expect(seen).toEqual(GROUP === OWN_GID ? [] : [0])
  })
})

describe('usable already: not touched', () => {
  it.each([[0o770], [0o2770], [0o775]])('the parent\'s group has full rights (%o)', (mode) => {
    dir(cfg(), GROUP, mode)
    expect(ready()).toBe(true)
    expect(rights(cfg())).toBe(`${GROUP} ${mode.toString(8)}`)
  })

  it.each([[0o770], [0o2770], [0o771], [0o774]])('the router\'s own group has full rights, and everyone else may not read it (%o)', (mode) => {
    dir(cfg(), OWN_GID, mode)
    expect(ready()).toBe(true)
    expect(rights(cfg())).toBe(`${OWN_GID} ${mode.toString(8)}`)
    expect(notices).toEqual([])
  })

  it('the router\'s own group has full rights on the agent\'s folder too', () => {
    dir(parent(), OWN_GID, 0o775)
    dir(cfg(), OWN_GID, 0o775)
    expect(ready()).toBe(true)
    expect(rights(cfg())).toBe(`${OWN_GID} 775`)
  })

  it.each([['the parent\'s', GROUP, 0o770], ['the router\'s own', OWN_GID, 0o775]])('the agent\'s own dir with full rights for its group: %s', (_n, gid, mode) => {
    dir(cfg(), gid, mode)
    hooks.uid = process.getuid!() + 1
    expect(ready()).toBe(true)
    expect(rights(cfg())).toBe(`${gid} ${mode.toString(8)}`)
  })
})

describe('left as it is, and the owner is told', () => {
  const left = (reason: string, before = rights(cfg())) => {
    expect(ready()).toBe(false)
    expect(rights(cfg())).toBe(before)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain(reason)
    expect(notices[0]).toContain('svc:')
    expect(notices[0]).toContain(cfg())
  }

  it.each([['the group may not write it', 0o750], ['it has the sticky bit', 0o1770]])('the parent is not shared: %s', (_n, mode) => {
    dir(cfg(), GROUP, 0o2755)
    chmodSync(parent(), mode)
    left('a felette lévő mappát')
  })

  it.skipIf(GROUP === OWN_GID)('the parent is not shared, and the router\'s own group has full rights on the dir', () => {
    dir(cfg(), OWN_GID, 0o775)
    chmodSync(parent(), 0o750)
    left('a felette lévő mappát')
  })

  it.each([['the parent\'s group', GROUP, 0o700], ['the parent\'s group, everyone else may', GROUP, 0o705], ['the router\'s own group', OWN_GID, 0o750]])(
    'the agent cannot read it today: %s', (_n, gid, mode) => {
      if (gid === OWN_GID && GROUP === OWN_GID) return
      dir(cfg(), gid, mode)
      left('ma sem olvashatja')
    })

  it.skipIf(THIRD === OWN_GID)('its group is neither the parent\'s nor the router\'s own', () => {
    dir(cfg(), THIRD, 0o755)
    left('kézzel állították be')
  })

  it('it is another user\'s', () => {
    dir(cfg(), GROUP, 0o755)
    hooks.uid = process.getuid!() + 1
    left('nem a dashboard felhasználójáé')
  })

  it('a link stands in its place', () => {
    const other = join(SANDBOX, 'other')
    dir(other, GROUP, 0o755)
    symlinkSync(other, cfg())
    left('nem valódi mappa')
    expect(lstatSync(cfg()).isSymbolicLink()).toBe(true)
  })

  it('new, but a dir of the router\'s with something in it was put in its place', () => {
    const other = join(SANDBOX, 'other')
    dir(other, GROUP, 0o755)
    writeFileSync(join(other, 'private'), 'x')
    hooks.afterMkdir = (path) => { rmSync(path, { recursive: true }); renameSync(other, path) }
    left('nem üres mappa', `${GROUP} 755`)
    expect(readFileSync(join(cfg(), 'private'), 'utf-8')).toBe('x')
  })

  it.runIf(process.platform !== 'linux')('new, and the name stands for another dir after the listing', () => {
    let moved = false
    hooks.afterReaddir = () => {
      if (moved) return
      moved = true
      renameSync(cfg(), join(SANDBOX, 'away'))
      dir(cfg(), GROUP, 0o755)
    }
    left('nem üres mappa', `${GROUP} 755`)
    expect(statSync(join(SANDBOX, 'away')).mode & 0o020).toBe(0)
  })
})

describe('a failure on the way leaves the old rights', () => {
  const EPERM = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) }
  const FAILS: Array<[string, () => void]> = [
    ['the group is refused', () => { hooks.chown = EPERM }],
    ['the group did not change', () => { hooks.chown = () => {} }],
    ['the rights are refused', () => { hooks.chmod = (fd, mode) => (mode === 0o2770 ? EPERM() : real.fchmodSync(fd, mode)) }],
    ['the setgid bit was dropped', () => { hooks.chmod = (fd, mode) => real.fchmodSync(fd, mode === 0o2770 ? 0o770 : mode) }],
  ]
  it.skipIf(GROUP === OWN_GID).each(FAILS)('%s', (_n, fail) => {
    dir(cfg(), OWN_GID, 0o775)
    fail()
    expect(ready()).toBe(false)
    expect(rights(cfg())).toBe(`${OWN_GID} 775`)
    expect(notices[0]).toContain('a régi jogával maradt')
  })

  it.skipIf(GROUP === OWN_GID)('the old group cannot be put back either: no write right stays, and the owner reads that', () => {
    dir(cfg(), OWN_GID, 0o755)
    hooks.chown = (fd, uid, gid) => (gid === GROUP ? real.fchownSync(fd, uid, gid) : EPERM())
    hooks.chmod = (fd, mode) => real.fchmodSync(fd, mode === 0o2770 ? 0o770 : mode)
    expect(ready()).toBe(false)
    expect(statSync(cfg()).mode & 0o020).toBe(0)
    expect(notices[0]).toContain('sem állt vissza teljesen')
  })
})

describe('the owner is told once', () => {
  it('for each reason, and again only after the dir was fine', () => {
    dir(cfg(), GROUP, 0o700)
    ready(); ready()
    expect(notices).toHaveLength(1)
    chmodSync(cfg(), 0o755)
    chmodSync(parent(), 0o750)
    ready(); ready()
    expect(notices).toHaveLength(2)
    chmodSync(cfg(), 0o700)
    chmodSync(parent(), 0o770)
    ready()
    expect(notices).toHaveLength(2)
    chmodSync(cfg(), 0o770)
    expect(ready()).toBe(true)
    chmodSync(cfg(), 0o700)
    ready()
    expect(notices).toHaveLength(3)
  })
})
