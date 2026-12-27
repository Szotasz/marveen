// IMPORTFILEROLLBACK1224: a fleet import that fails leaves every file as it was: an overwritten one byte for byte with
// its old mode, one the import made gone, and the database as it was. Once the rows are committed, no file goes back.
// Run in a real temporary folder and on the real schema (':memory:'), with the errors forced.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { createHash } from 'node:crypto'
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

const at = vi.hoisted(() => {
  const root = (process.env.TMPDIR ?? '/tmp').replace(/\/$/, '') + `/fleet-import-rollback-${process.pid}-${Date.now()}`
  // env.ts reads this when it is loaded: the .env of the import is the temporary one.
  process.env.CLAUDECLAW_ENV_DIR = `${root}/project`
  return { root, project: `${root}/project`, store: `${root}/project/store`, home: `${root}/home` }
})
const logged = vi.hoisted(() => [] as unknown[][])
/** What a test forces. `foreignInode`: the next look at that open file reports another owner. */
const force = vi.hoisted(() => ({
  foreignInode: 0,
  chowns: [] as number[][],
  openFails: (_path: string): boolean => false,
  chmodFails: false,
  renameFails: (_to: string): boolean => false,
  afterBoundary: false,
  registry: false,
}))

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  const refuse = (code: string) => Object.assign(new Error(`${code}: forced`), { code })
  const mocked = {
    ...real,
    openSync: (path: string, ...rest: [number, number?]) => {
      if (force.openFails(path)) throw refuse('ENOSPC')
      return real.openSync(path, ...rest)
    },
    fstatSync: (fd: number) => {
      const st = real.fstatSync(fd)
      if (force.foreignInode !== 0 && st.ino === force.foreignInode) {
        // Once: the number can be given to a new file later.
        force.foreignInode = 0
        st.uid = 54321
        st.gid = 54321
      }
      return st
    },
    // Never the real one: as root it would give the file away.
    fchownSync: (_fd: number, uid: number, gid: number) => {
      force.chowns.push([uid, gid])
      throw refuse('EPERM')
    },
    fchmodSync: (fd: number, mode: number) => {
      if (force.chmodFails) throw refuse('EIO')
      real.fchmodSync(fd, mode)
    },
    renameSync: (from: string, to: string) => {
      if (force.renameFails(to)) throw refuse('EIO')
      real.renameSync(from, to)
    },
  }
  return { ...mocked, default: mocked }
})
vi.mock('node:os', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:os')>()
  return { ...real, default: { ...real, homedir: () => at.home }, homedir: () => at.home }
})
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  PROJECT_ROOT: at.project, STORE_DIR: at.store, MAIN_AGENT_ID: 'marveen',
}))
vi.mock('../db.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db.js')>()),
  // Fire-and-forget network work, not part of this check.
  backfillEmbeddings: async () => 0,
}))
vi.mock('../web/atomic-write.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/atomic-write.js')>()
  return {
    ...real,
    atomicWriteFileSync: (path: string, ...rest: [string | Buffer, { mode?: number }?]) => {
      if (!path.startsWith(`${at.root}/`)) throw new Error(`a write outside the temporary folder: ${path}`)
      real.atomicWriteFileSync(path, ...rest)
    },
  }
})
vi.mock('../web/agent-engine-boundary.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/agent-engine-boundary.js')>()
  return {
    ...real,
    writeEngineBoundaryRecord: (name: string, record: Parameters<typeof real.writeEngineBoundaryRecord>[1]) => {
      real.writeEngineBoundaryRecord(name, record)
      if (force.afterBoundary && record !== null) throw new Error('forced after the rename')
    },
  }
})
vi.mock('../web/schedule-registry.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/schedule-registry.js')>()
  return {
    ...real,
    registerScheduledTask: (...a: Parameters<typeof real.registerScheduledTask>) => {
      if (force.registry) throw new Error('forced after the commit')
      return real.registerScheduledTask(...a)
    },
  }
})
// The import writes the vault's files only; the machine's Keychain must not be asked at all.
vi.mock('../web/keychain.js', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>()
  return Object.fromEntries(Object.entries(real).map(([name, v]) => [name, typeof v === 'function' ? () => { throw new Error(`the Keychain was asked: ${name}`) } : v]))
})
vi.mock('../logger.js', () => {
  const log = (...a: unknown[]) => { logged.push(a) }
  return { logger: { info: () => {}, debug: () => {}, warn: log, error: log } }
})

import { getDb, initDatabase } from '../db.js'
import { parseRoleTable, writeRoleTable } from '../kanban-roles.js'
import { AGENTS_BASE_DIR, readAgentEngineConfig } from '../web/agent-config.js'
import { codexLaunchFilePath, codexRelayDir } from '../web/agent-engine.js'
import { engineBoundaryPath, hasCodexTrace, readEngineBoundaryStore } from '../web/agent-engine-boundary.js'
import { importFleet } from '../web/fleet-transfer.js'
import { SCHEDULED_TASKS_DIR } from '../web/scheduled-tasks-io.js'

const put = (path: string, content: string, mode: number) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  chmodSync(path, mode)
}
/** Every file under the temporary folder: its mode and its content's hash (no content in a failure's output); a folder: its mode; a link: its target. */
const tree = (): Record<string, string> => Object.fromEntries((readdirSync(at.root, { recursive: true, withFileTypes: true }))
  .map((e) => {
    const path = join(e.parentPath, e.name)
    if (e.isSymbolicLink()) return [relative(at.root, path), `link ${readlinkSync(path)}`]
    const mode = (statSync(path).mode & 0o777).toString(8)
    return [relative(at.root, path), e.isDirectory() ? `${mode} folder` : `${mode} ${createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 12)}`]
  }).sort())
/** What differs from `was`, by path. */
const differences = (was: Record<string, string>) => {
  const is = tree()
  return {
    changed: Object.keys(was).filter((p) => p in is && is[p] !== was[p]),
    gone: Object.keys(was).filter((p) => !(p in is)),
    left: Object.keys(is).filter((p) => !(p in was)),
  }
}
const NONE = { changed: [], gone: [], left: [] }
const files = (t: Record<string, string>) => Object.keys(t).filter((p) => !t[p]!.endsWith(' folder'))

const NEW = 'NEW'
const agent = (name: string, config: Record<string, unknown> = {}) => ({
  name, config: { model: 'claude-sonnet-5', ...config }, claudeMd: `${NEW} rules`, soulMd: `${NEW} soul`, mcp: { mcpServers: {} }, settings: { note: NEW },
  channelsAccess: { telegram: { note: NEW } }, avatar: Buffer.from(NEW).toString('base64'), avatarExt: 'png', agentSkills: [{ name: 'regi-skill', skillMd: NEW }],
})
/** An agent whose engine record goes into the boundary store. */
const CODEX = { engine: 'codex', codexConfigDir: '/src/home', codexSandbox: 'relay' }
const fleet = (change: Record<string, unknown> = {}) => JSON.stringify({
  schemaVersion: 1, exportedAt: '2026-01-01T00:00:00.000Z', sourceHost: 'test-host',
  mainAgent: { agentId: 'masik', identity: { MAIN_AGENT_ID: 'masik', BOT_NAME: 'Masik' }, claudeMd: NEW, soulMd: NEW, config: { note: NEW }, mcp: {}, settings: { note: NEW }, channelsAccess: {} },
  agents: [agent('regi'), agent('uj')],
  skills: [{ name: 'kozos', skillMd: NEW }, { name: 'uj-kozos', skillMd: NEW }],
  scheduledTasks: [{ dirName: 'feladat', skillMd: NEW, config: { cron: '0 8 * * *' } }],
  memories: [], dailyLogs: [],
  kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [] },
  ideaBox: { ideas: [], comments: [], statusLog: [] },
  teamNotes: [{ id: 'n1', assignee: 'regi', content: 'note', created_at: 1, created_by: 'test' }],
  dashboardSettings: { autonomy: { note: NEW }, autoRestart: { note: NEW }, agentsDesired: { note: NEW }, norbertPersonal: {} },
  vault: { vaultKey: `${NEW}-key`, entries: [], bindings: [] },
  ...change,
})

/** The target before the import, with modes the import would not give itself. */
function seed(overrides = '{"old":"overrides"}'): void {
  const p = at.project, a = join(p, 'agents', 'regi')
  for (const f of ['CLAUDE.md', 'SOUL.md', 'agent-config.json', '.mcp.json', '.claude/settings.json']) {
    put(join(p, f), `{"old":"main ${f}"}`, 0o640)
    put(join(a, f), `{"old":"regi ${f}"}`, 0o640)
  }
  put(join(a, '.claude/channels/telegram/access.json'), '{"old":"access"}', 0o600)
  put(join(a, 'avatar.png'), 'old picture', 0o644)
  put(join(a, '.claude/skills/regi-skill/SKILL.md'), 'old agent skill', 0o644)
  put(join(p, '.env'), 'MAIN_AGENT_ID=marveen\nOTHER=kept\n', 0o600)
  for (const f of ['autonomy-config.json', 'auto-restart.json', 'agents-desired.json']) put(join(at.store, f), `{"old":"${f}"}`, 0o644)
  put(join(at.store, 'config-overrides.json'), overrides, 0o640)
  put(join(at.store, '.vault-key'), 'old-key', 0o400)
  put(join(at.store, 'vault.json'), '{"entries":[{"old":true}]}', 0o600)
  put(join(at.store, 'vault-bindings.json'), '{"bindings":[]}', 0o644)
  put(join(at.home, '.claude/skills/kozos/SKILL.md'), 'old shared skill', 0o644)
  put(join(at.home, '.claude/scheduled-tasks/feladat/SKILL.md'), 'old task', 0o644)
  put(join(at.home, '.claude/scheduled-tasks/feladat/task-config.json'), '{"old":"task"}', 0o644)
}

const run = (change?: Record<string, unknown>) => importFleet(fleet(change), { vaultPassword: 'only-asks-for-the-vault', apply: true })
/** The message of the import's error; an import that goes through fails the test. */
const failure = (change?: Record<string, unknown>): string => {
  try { run(change) } catch (err) { return (err as Error).message }
  throw new Error('the import went through')
}
const notes = () => (getDb().prepare('SELECT count(*) AS n FROM team_notes').get() as { n: number }).n
const failInTransaction = () => getDb().exec(`CREATE TRIGGER forced BEFORE INSERT ON team_notes BEGIN SELECT RAISE(ABORT, 'forced'); END`)
/** A deferred foreign key is checked at COMMIT, after every statement and every file of the import. */
const failAtCommit = () => getDb().exec(`CREATE TABLE parent_row (id INTEGER PRIMARY KEY);
  CREATE TABLE child_row (parent INTEGER REFERENCES parent_row(id) DEFERRABLE INITIALLY DEFERRED);
  CREATE TRIGGER forced AFTER INSERT ON team_notes BEGIN INSERT INTO child_row VALUES (1); END`)
const UNCHANGED = 'Semmi nem változott: az adatbázis és a fájlok a régiek.'
const PARTLY = 'Az import részben hatott: az adatbázis a régi, de nem minden fájl.'
/** The first file the import would write: the very same one afterwards, not one put back. */
const firstFile = () => lstatSync(join(at.project, 'CLAUDE.md')).ino

beforeEach(() => {
  rmSync(at.root, { recursive: true, force: true })
  mkdirSync(at.root, { recursive: true })
  logged.length = 0
  Object.assign(force, { foreignInode: 0, chowns: [], openFails: () => false, chmodFails: false, renameFails: () => false, afterBoundary: false, registry: false })
  initDatabase(':memory:')
  // No path of the import may leave the temporary folder: checked before the first import, not after it.
  for (const path of [AGENTS_BASE_DIR, SCHEDULED_TASKS_DIR, engineBoundaryPath()]) expect(path.startsWith(`${at.root}/`)).toBe(true)
})
afterAll(() => { rmSync(at.root, { recursive: true, force: true }) })

describe('a failed fleet import leaves the files as they were', () => {
  it('the import itself goes through here, and writes every seeded file', () => {
    seed()
    const before = tree()
    expect(run()).toMatchObject({ ok: true, imported: { mainAgent: true, agents: ['regi', 'uj'], teamNotes: 1 } })
    const { changed, gone } = differences(before)
    expect(changed).toEqual(files(before))
    expect(gone).toEqual([])
  })

  it("an imported agent the owner's role table does not list gets its row at once", () => {
    seed()
    writeRoleTable(getDb(), parseRoleTable(JSON.stringify({ mod: 'megállít', munkafajtak: ['kód'], projektek: [], ugynokok: { regi: { munka: { 'kód': ['*'] } } } }), ['regi']))
    run()
    expect(getDb().prepare('SELECT agent, kind, project FROM kanban_role_permissions ORDER BY agent').all())
      .toEqual([{ agent: 'regi', kind: 'kód', project: '*' }, { agent: 'uj', kind: '', project: 'unlisted' }])
  })

  it('an error inside the transaction: nothing changed, the answer says so, and no owner was touched', () => {
    seed()
    failInTransaction()
    const before = tree()
    expect(failure()).toBe(`forced -- ${UNCHANGED}`)
    expect({ ...differences(before), notes: notes() }).toEqual({ ...NONE, notes: 0 })
    expect(force.chowns).toEqual([])
  })

  it('the commit itself fails: the last files go back too, the vault and the .env among them', () => {
    seed()
    failAtCommit()
    const before = tree()
    expect(failure()).toBe(`FOREIGN KEY constraint failed -- ${UNCHANGED}`)
    expect({ ...differences(before), notes: notes() }).toEqual({ ...NONE, notes: 0 })
  })

  it('the engine boundary store throws after its rename: it goes back too, or away if the import made it', () => {
    for (const existed of [true, false]) {
      rmSync(at.root, { recursive: true, force: true })
      seed()
      if (existed) put(engineBoundaryPath(), '{"version":1,"agents":{}}', 0o600)
      force.afterBoundary = true
      const before = tree()
      expect(failure({ agents: [agent('regi'), agent('uj', CODEX)] })).toBe(`forced after the rename -- ${UNCHANGED}`)
      expect({ existed, ...differences(before), notes: notes() }).toEqual({ existed, ...NONE, notes: 0 })
    }
  })

  it('a step after the commit fails: the files and the rows stay new, and the answer is a warning', () => {
    seed()
    force.registry = true
    const before = tree()
    const result = run() as { ok?: boolean; warnings?: string[] }
    expect(result.ok).toBe(true)
    expect(result.warnings).toContain('Az ütemezés nincs nyilvántartásba véve, ezért nem fut: feladat.')
    expect(differences(before).changed).toEqual(files(before))
    expect(notes()).toBe(1)
  })

  it('a file written twice goes back to what stood there before the first write', () => {
    seed()
    failInTransaction()
    const before = tree()
    expect(failure({ skills: [{ name: 'kozos', skillMd: 'first' }, { name: 'kozos', skillMd: 'second' }] })).toBe(`forced -- ${UNCHANGED}`)
    expect(differences(before)).toEqual(NONE)
  })

  it('a link at the path goes back as the same link, and the file behind it is never touched', () => {
    seed()
    const behind = join(at.root, 'elsewhere.md'), link = join(at.project, 'CLAUDE.md')
    put(behind, 'behind the link', 0o644)
    rmSync(link)
    symlinkSync(behind, link)
    failInTransaction()
    const before = tree()
    expect(before['project/CLAUDE.md']).toBe(`link ${behind}`)
    // The forced error, not a refusal of the link.
    expect(failure()).toBe(`forced -- ${UNCHANGED}`)
    expect(differences(before)).toEqual(NONE)
  })
})

describe('what can be known before stops the import before its first write', () => {
  it('a config-overrides.json that is not JSON', () => {
    seed('{ not json')
    const before = tree(), first = firstFile()
    expect(failure()).toMatch(/config-overrides\.json is not valid JSON.* -- Semmi nem változott/)
    expect({ ...differences(before), notes: notes() }).toEqual({ ...NONE, notes: 0 })
    expect(firstFile()).toBe(first)
  })

  it('an engine boundary store that is not JSON', () => {
    seed()
    put(engineBoundaryPath(), '{ not json', 0o600)
    const before = tree(), first = firstFile()
    expect(failure()).toContain('engine boundary store is unreadable')
    expect(differences(before)).toEqual(NONE)
    expect(firstFile()).toBe(first)
  })

  // root reads a 0000 file: the case does not exist there.
  it.skipIf(process.getuid?.() === 0)('an old file that cannot be read', () => {
    seed()
    const file = join(at.store, 'agents-desired.json')
    chmodSync(file, 0o000)
    const first = firstFile()
    expect(failure()).toBe(`${file} exists but cannot be read (EACCES); refusing to overwrite it -- ${UNCHANGED}`)
    expect(firstFile()).toBe(first)
  })

  it('a folder where a file belongs', () => {
    seed()
    const file = join(at.store, 'auto-restart.json')
    rmSync(file)
    mkdirSync(file)
    const before = tree(), first = firstFile()
    expect(failure()).toBe(`${file} is not a regular file; refusing to overwrite it -- ${UNCHANGED}`)
    expect(differences(before)).toEqual(NONE)
    expect(firstFile()).toBe(first)
  })
})

describe('a file that cannot be put back is named, and the others still go back', () => {
  it('one file: the answer and the log name it, and neither holds its content', () => {
    seed()
    failInTransaction()
    const soul = join(at.project, 'SOUL.md')
    // The import's own rename goes through, the one that puts the file back does not.
    let renames = 0
    force.renameFails = (to) => to === soul && ++renames > 1
    const before = tree()
    const message = failure()
    expect(message).toBe(`forced -- ${PARTLY} Nem álltak vissza: ${soul}.`)
    expect(differences(before)).toEqual({ ...NONE, changed: ['project/SOUL.md'] })
    expect(logged).toContainEqual([{ err: 'forced', notRestored: [soul], ownerLost: [] }, 'Fleet import failed, files put back'])
    expect(JSON.stringify([message, logged])).not.toContain('main SOUL.md')
  })

  it('a file that stops half way, its old content already written out, leaves no temporary file behind', () => {
    seed()
    failInTransaction()
    force.chmodFails = true
    const before = tree()
    expect(failure()).toContain(PARTLY)
    const { changed, gone, left } = differences(before)
    expect(changed).toContain('project/CLAUDE.md')
    expect({ gone, left }).toEqual({ gone: [], left: [] })
  })

  it('the vault goes back all or none: the old key beside the new content would open neither', () => {
    seed()
    failAtCommit()
    const vault = ['.vault-key', 'vault.json', 'vault-bindings.json'].map((f) => join(at.store, f))
    force.openFails = (path) => path.startsWith(`${vault[1]}.`)
    const before = tree()
    const message = failure()
    expect(message).toContain(PARTLY)
    for (const f of vault) expect(message).toContain(f)
    const { changed, gone, left } = differences(before)
    expect(changed.sort()).toEqual(vault.map((f) => relative(at.root, f)).sort())
    expect({ gone, left }).toEqual({ gone: [], left: [] })
    expect(JSON.stringify([message, logged])).not.toContain('old-key')
  })

  it("another user's file: content and mode go back, the lost owner is named, the mode is not loosened", () => {
    seed()
    failInTransaction()
    const mcp = join(at.project, 'agents/regi/.mcp.json')
    chmodSync(mcp, 0o600)
    force.foreignInode = lstatSync(mcp).ino
    const before = tree()
    expect(before['project/agents/regi/.mcp.json']).toMatch(/^600 /)
    expect(failure()).toBe(`forced -- ${PARTLY} A tartalmuk és a joguk a régi, de a tulajdonosuk a dashboard felhasználója lett, ` +
      `ezért az ügynök lehet, hogy nem tudja olvasni őket: ${mcp} (régi tulajdonos: 54321:54321).`)
    expect(differences(before)).toEqual(NONE)
    expect(force.chowns).toEqual([[54321, 54321]])
  })

  it.each([
    ['4755', false], ['2755', false], ['4755', true], ['2755', true],
  ])('a %s file goes back with its content and plain rights (owner kept: %s)', (rights, ownerKept) => {
    seed()
    failInTransaction()
    const rules = join(at.project, 'agents/regi/CLAUDE.md')
    const old = readFileSync(rules, 'utf-8')
    // A group this process is in, for the folder too: on macOS a new file has its folder's group.
    const files = readdirSync(dirname(rules), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(dirname(rules), e.name))
    for (const path of [dirname(rules), ...files]) chownSync(path, process.getuid!(), process.getgid!())
    chmodSync(rules, parseInt(rights, 8))
    expect((statSync(rules).mode & 0o7777).toString(8)).toBe(rights)
    if (!ownerKept) force.foreignInode = lstatSync(rules).ino
    expect(failure()).toContain(ownerKept ? UNCHANGED : PARTLY)
    expect(readFileSync(rules, 'utf-8')).toBe(old)
    expect((statSync(rules).mode & 0o7777).toString(8)).toBe('755')
    expect(force.chowns).toEqual(ownerKept ? [] : [[54321, 54321]])
  })
})

describe('the launch file of an overrides agent that an import replaces', () => {
  const launch = () => codexLaunchFilePath('regi')
  const OWNER = { engine: 'codex', codexConfigDir: '/old/home', codexIdentity: 'overrides', codexSandbox: 'relay', origin: 'api' }
  const WAITS = { engine: 'claude', pending: ['engine'], origin: 'import' }
  const store = (agents: Record<string, unknown>) => put(engineBoundaryPath(), JSON.stringify({ version: 1, agents }), 0o600)
  const record = (name = 'regi') => {
    const s = readEngineBoundaryStore()
    if (!s.ok) throw new Error('the boundary store is unreadable')
    return s.agents[name]
  }
  const warnings = (result: unknown) => ((result as { warnings?: string[] }).warnings ?? []).join('\n')
  beforeEach(() => {
    seed()
    store({ regi: OWNER })
    put(launch(), 'sandbox_mode="workspace-write"\n', 0o600)
    expect(launch().startsWith(`${at.root}/`)).toBe(true)
  })

  it('goes with an import of a plain Claude agent, which then waits for the owner', () => {
    expect(warnings(run())).toContain("Engine boundary waits for the owner's confirmation: regi")
    expect(existsSync(launch())).toBe(false)
    expect(record()).toEqual(WAITS)
    // What the start asks: a pending field refuses it.
    expect(readAgentEngineConfig('regi')).toMatchObject({ engine: 'claude', pending: ['engine'] })
    // An agent that never ran Codex here waits for nobody.
    expect(record('uj')).toBeUndefined()
    expect(readAgentEngineConfig('uj').pending).toBeUndefined()
  })

  it('a second import does not lift the wait, though no trace is left by then', () => {
    run()
    run()
    expect(existsSync(launch())).toBe(false)
    expect(record()).toEqual(WAITS)
  })

  it('a Codex package in between does not lift the wait either', () => {
    store({ regi: { ...OWNER, codexSandbox: 'full-access' } })
    run({ agents: [agent('regi', CODEX)] })
    expect(record()).toEqual({ ...CODEX, codexIdentity: 'seat', origin: 'import' })
    expect(hasCodexTrace('regi', join(AGENTS_BASE_DIR, 'regi'))).toBe(false)
    expect(warnings(run())).toContain("Engine boundary waits for the owner's confirmation: regi")
    expect(record()).toEqual(WAITS)
    expect(readAgentEngineConfig('regi')).toMatchObject({ engine: 'claude', pending: ['engine'] })
  })

  it.each([
    ['a Codex record', { ...OWNER, codexIdentity: 'seat', codexSandbox: 'full-access' }],
    ['a Claude record with only the sandbox waiting', { engine: 'claude', pending: ['codexSandbox'], origin: 'import' }],
  ])('over %s it waits with no trace left', (_what, old) => {
    rmSync(launch())
    store({ regi: old })
    expect(hasCodexTrace('regi', join(AGENTS_BASE_DIR, 'regi'))).toBe(false)
    run()
    expect(record()).toEqual(WAITS)
  })

  it('once the owner confirmed Claude, an import asks nothing more', () => {
    rmSync(launch())
    store({ regi: { engine: 'claude', origin: 'api' } })
    run()
    expect(record()).toBeUndefined()
    expect(readAgentEngineConfig('regi').pending).toBeUndefined()
  })

  it('a relay spool alone makes it wait too, and the import leaves the spool', () => {
    rmSync(launch())
    mkdirSync(codexRelayDir('regi'), { recursive: true })
    run()
    expect(record()).toEqual(WAITS)
    expect(existsSync(codexRelayDir('regi'))).toBe(true)
  })

  it('goes with an import of a Codex agent, whose own record is kept as the package gives it', () => {
    run({ agents: [agent('regi', CODEX)] })
    expect(existsSync(launch())).toBe(false)
    expect(record()).toEqual({ ...CODEX, codexIdentity: 'seat', origin: 'import' })
  })

  it('a link in its place is removed, not followed', () => {
    const behind = join(at.root, 'behind')
    put(behind, 'kept', 0o644)
    rmSync(launch())
    symlinkSync(behind, launch())
    run()
    expect(lstatSync(launch(), { throwIfNoEntry: false })).toBeUndefined()
    expect(readFileSync(behind, 'utf-8')).toBe('kept')
  })

  it('a failed import puts it back with its mode, and the old record too', () => {
    failAtCommit()
    const before = tree()
    expect(failure()).toBe(`FOREIGN KEY constraint failed -- ${UNCHANGED}`)
    expect(differences(before)).toEqual(NONE)
    expect(record()).toEqual(OWNER)
  })
})
