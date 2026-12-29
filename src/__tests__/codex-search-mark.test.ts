// CODEXSEARCHTAINT1224: after an agent's web search ends, its messages stay untrusted until its next start, and the ones
// written before that start stay untrusted for good.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const harness = vi.hoisted(() => ({ calls: [] as { file: string; args: string[] }[], onSession: null as null | (() => void), sessions: (): string => '' }))
const { sandbox } = await vi.hoisted(async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path')
  return { sandbox: fs.mkdtempSync(path.join(os.tmpdir(), 'codex-search-mark-')) }
})
vi.mock('../config.js', async original => ({
  ...await original<typeof import('../config.js')>(),
  get PROJECT_ROOT() { return sandbox },
  get STORE_DIR() { return join(sandbox, 'store') },
  CHANNEL_PROVIDER: 'telegram',
}))
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFileSync: vi.fn((file: string, args: readonly string[] = []) => {
    harness.calls.push({ file, args: [...args] })
    if (args.includes('new-session')) harness.onSession?.()
    if (args.includes('list-sessions')) return harness.sessions()
    if (file === 'bash') return 'exec codex\n'
    if (file === 'ps') return spawnSync(file, [...args], { encoding: 'utf-8' }).stdout // stopDashboardRelay's check of its daemon
    return ''
  }),
}))
vi.mock('../platform.js', async original => ({
  ...await original<typeof import('../platform.js')>(), makeLazyBinResolver: (name: string) => () => name,
}))
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(), homedir: () => resolve('test-tmp', 'isolated-home'),
}))
// A searching agent starts only on macOS for now; these starts are about the mark, on any machine.
vi.mock('../web/codex-cli.js', async original => ({
  ...await original<typeof import('../web/codex-cli.js')>(), codexWebSearchOnThisSystem: () => true,
}))
vi.mock('../web/agent-scaffold.js', async original => ({
  ...await original<typeof import('../web/agent-scaffold.js')>(), scaffoldAgentDir: vi.fn(),
}))
vi.mock('../web/requeue-notice.js', () => ({ requeueAbandonedAndNotify: vi.fn() }))
vi.mock('../notify.js', () => ({ notifyChannel: vi.fn(), notifyTelegram: vi.fn() }))

const boundary = await import('../web/agent-engine-boundary.js')
const { initDatabase, createAgentMessage, getDb, lastAgentMessageId } = await import('../db.js')
const { classifyAgentMessage } = await import('../web/agent-message-wrap.js')
const { agentDir } = await import('../web/agent-config.js')
const { agentSessionName, startAgentProcess, stopDashboardRelay } = await import('../web/agent-process.js')
const { MAIN_AGENT_ID } = await import('../config.js')
const { seedAgentConfig } = await import('./helpers/engine-boundary-seed.js')

const NAME = 'searcher'
const store = join(sandbox, 'store')
const storePath = boundary.engineBoundaryPath(store)
const home = join(sandbox, 'codex-home')
const requests = join(store, 'codex-relay', NAME, 'requests')
const relay = { engine: 'codex', codexConfigDir: home, codexSandbox: 'relay', codexIdentity: 'seat' } as const
const open = { ...relay, codexSandbox: 'full-access' } as const
const set = (config: Record<string, unknown>, name = NAME) => seedAgentConfig(agentDir(name), name, store, config)
const marks = () => JSON.parse(readFileSync(storePath, 'utf-8')).searchMarks
const say = (from = NAME) => createAgentMessage(from, MAIN_AGENT_ID, 'report')
const category = (row: { id: number }) =>
  classifyAgentMessage(getDb().prepare('SELECT * FROM agent_messages WHERE id = ?').get(row.id) as never)?.category

initDatabase()
afterAll(() => rmSync(sandbox, { recursive: true, force: true }))
beforeEach(() => {
  harness.calls.length = 0
  harness.onSession = null
  harness.sessions = () => ''
  for (const path of [storePath, join(store, 'codex-relay'), join(sandbox, 'agents')]) rmSync(path, { recursive: true, force: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'auth.json'), '')
  set({ ...relay, codexWebSearch: true })
})

describe('the mark opens on every way out of web search', () => {
  it.each([
    ['the switch', () => set(relay)],
    ['the open mode', () => set(open)],
    ['the Claude engine', () => set({ engine: 'claude' })],
    ['the removal', () => boundary.writeEngineBoundaryRecord(NAME, null, storePath)],
  ])('%s', (_what, leave) => {
    const before = say()
    leave()
    expect(marks()).toEqual({ [NAME]: 'open' })
    expect([category(before), category(say())]).toEqual(['untrusted', 'untrusted'])
  })

  it('an import over the agent', () => {
    // Both importers write the record this gives.
    const { record } = boundary.importBoundary({ engine: 'codex', codexConfigDir: home, codexWebSearch: true })
    boundary.writeEngineBoundaryRecord(NAME, record, storePath)
    expect(marks()).toEqual({ [NAME]: 'open' })
  })

  it('an agent that never searched gets none, and its messages stay trusted', () => {
    set(relay, 'closed')
    set({ engine: 'claude' }, 'closed')
    expect(marks()).toBeUndefined()
    expect(category(say('closed'))).toBe('trusted-peer')
  })
})

describe('the mark survives', () => {
  it('later saves of this agent and of another, and its removal and creation under the same name', () => {
    set(relay)
    const old = say()
    set({ ...relay, codexModel: 'gpt-x' })
    set({ engine: 'claude' })
    set(relay, 'other')
    boundary.writeEngineBoundaryRecord('other', null, storePath)
    boundary.writeEngineBoundaryRecord(NAME, null, storePath)
    set({ engine: 'claude' })
    expect(marks()).toEqual({ [NAME]: 'open' })
    expect(category(old)).toBe('untrusted')
  })

  it.each([['a string', '"soon"'], ['a negative id', '-1'], ['a fraction', '1.5'], ['null', 'null']])('a malformed mark (%s) reads as an unreadable store and is not overwritten', (_what, value) => {
    set(relay)
    mkdirSync(requests, { recursive: true })
    const body = readFileSync(storePath, 'utf-8').replace('"open"', value)
    writeFileSync(storePath, body)
    expect(boundary.readEngineBoundaryStore(storePath)).toEqual({ ok: false })
    expect(category(say())).toBe('untrusted')
    expect(() => boundary.closeSearchMark(NAME, 5, storePath)).toThrow('unreadable')
    expect(() => set(relay)).toThrow('unreadable')
    expect(readFileSync(storePath, 'utf-8')).toBe(body)
  })
})

describe('the next start closes the mark', () => {
  it.each([
    ['the open Codex mode', open],
    ['the Claude engine', { engine: 'claude' }],
  ])('%s: earlier messages stay untrusted, later ones are trusted', async (_what, config) => {
    const during = say()
    set(config)
    const between = say()
    mkdirSync(requests, { recursive: true })
    writeFileSync(join(requests, 'a.json'), '{}')
    let markAtSession: unknown
    let unsentAtSession: string[] = []
    harness.onSession = () => { markAtSession = marks(); unsentAtSession = readdirSync(requests) }
    expect(await startAgentProcess(NAME)).toMatchObject({ ok: true })
    expect(markAtSession).toEqual({ [NAME]: between.id })
    expect(unsentAtSession).toEqual([])
    expect(category(during)).toBe('untrusted')
    expect(category(between)).toBe('untrusted')
    expect(category(say())).toBe('trusted-peer')
    // A receipt row carries the agent's name like any other row of it.
    expect(category(createAgentMessage(NAME, MAIN_AGENT_ID, `[Eredmény] msg_id:${between.id}`))).toBe('trusted-peer')
  })

  it('the closed mode: a request left unsent is gone before the new relay looks at the spool', async () => {
    // A stand-in relay: it notes what it finds, says it is ready, and waits for its stop. It sends nothing.
    mkdirSync(join(sandbox, 'scripts', 'codex-relay'), { recursive: true })
    writeFileSync(join(sandbox, 'scripts', 'codex-relay', 'relay.mjs'), `
      import { appendFileSync, readdirSync, writeFileSync } from 'node:fs'
      const dir = process.argv[process.argv.indexOf('--relay-dir') + 1]
      appendFileSync(dir + '/found', JSON.stringify(readdirSync(dir + '/requests')) + '\\n')
      writeFileSync(dir + '/relay.ready', String(process.pid))
      setInterval(() => {}, 1000)
    `)
    try {
      expect(await startAgentProcess(NAME)).toMatchObject({ ok: true }) // searching: no mark, nothing dropped
      const during = say()
      set(relay)
      writeFileSync(join(requests, 'late.json'), '{}')
      expect(await startAgentProcess(NAME)).toMatchObject({ ok: true })
      expect(readFileSync(join(requests, '..', 'found'), 'utf-8')).toBe('[]\n[]\n')
      expect(marks()).toEqual({ [NAME]: during.id })
      expect([category(during), category(say())]).toEqual(['untrusted', 'trusted-peer'])

      // Off and on again before a start: the agent searches in the session that starts, so the mark stays open.
      set({ ...relay, codexWebSearch: true })
      set(relay)
      set({ ...relay, codexWebSearch: true })
      expect(await startAgentProcess(NAME)).toMatchObject({ ok: true })
      expect(marks()).toEqual({ [NAME]: 'open' })
    } finally { await stopDashboardRelay(NAME) }
  })

  it('a start with web search on again leaves the mark; the next round closes at a later id', async () => {
    set(open)
    expect(await startAgentProcess(NAME)).toMatchObject({ ok: true })
    const first = marks()[NAME]
    const trusted = say()
    expect(category(trusted)).toBe('trusted-peer')
    set({ ...relay, codexWebSearch: true })
    expect(boundary.searchMarkToClose(NAME, storePath)).toBe(false)
    const again = say()
    expect(category(again)).toBe('untrusted')
    set(open)
    expect(marks()).toEqual({ [NAME]: 'open' })
    expect(boundary.searchMarkToClose(NAME, storePath)).toBe(true)
    expect(await startAgentProcess(NAME)).toMatchObject({ ok: true })
    expect(marks()[NAME]).toBe(again.id)
    expect(marks()[NAME]).toBeGreaterThan(first)
    expect(category(again)).toBe('untrusted')
    expect(category(say())).toBe('trusted-peer')
  })

  it.each(['link', 'locked'])('unsent requests that cannot be dropped (%s) leave the mark open, and the agent still starts', async kind => {
    set(open)
    const victim = join(sandbox, 'victim')
    mkdirSync(victim, { recursive: true })
    writeFileSync(join(victim, 'keep.json'), '{}')
    if (kind === 'link') {
      mkdirSync(join(requests, '..'), { recursive: true })
      symlinkSync(victim, requests)
    } else {
      mkdirSync(requests, { recursive: true })
      writeFileSync(join(requests, 'a.json'), '{}')
      chmodSync(requests, 0o500)
    }
    try {
      expect(await startAgentProcess(NAME)).toMatchObject({ ok: true })
      expect(marks()).toEqual({ [NAME]: 'open' })
      expect(category(say())).toBe('untrusted')
      expect(readdirSync(victim)).toEqual(['keep.json'])
    } finally { if (kind === 'locked') chmodSync(requests, 0o700) }
  })

  it('a session another start made in the meantime leaves the mark open', async () => {
    set(open)
    mkdirSync(requests, { recursive: true })
    writeFileSync(join(requests, 'a.json'), '{}')
    // Not there at the start's own check; there once the unsent requests are dropped.
    harness.sessions = () => existsSync(join(requests, 'a.json')) ? '' : `${agentSessionName(NAME)}\n`
    await startAgentProcess(NAME)
    expect(readdirSync(requests)).toEqual([])
    expect(marks()).toEqual({ [NAME]: 'open' })
    expect(category(say())).toBe('untrusted')
  })

  it('the ids it compares are never given out twice', () => {
    const last = say().id
    expect(lastAgentMessageId()).toBe(last)
    getDb().prepare('DELETE FROM agent_messages WHERE id = ?').run(last)
    expect(say().id).toBeGreaterThan(last)
  })

  it('every start path writes the end of the mark right before its new session', () => {
    const src = readFileSync(resolve('src/web/agent-process.ts'), 'utf-8')
    const sessions = [...src.matchAll(/runTmux\([^\n]*'new-session'/g)].map(m => src.slice(0, m.index).trimEnd().split('\n').at(-1)!.trim())
    // The last one is the same start's relaunch from /tmp, after its mark is closed.
    expect(sessions).toEqual(['endSearchMark()', 'endSearchMark()', 'endSearchMark()', expect.stringMatching(/prepareFallbackClaudeMd/)])
  })
})

describe('a start begins a new Codex conversation', () => {
  it.each([
    ['nothing set', {}, false],
    ['a model and an effort', { MARVEEN_CODEX_MODEL: 'gpt-x', MARVEEN_CODEX_EFFORT: 'low' }, false],
    ['the overrides identity', { MARVEEN_CODEX_MODEL: 'gpt-x' }, true],
  ])('the launcher passes options only, never a command such as resume or fork: %s', (_what, env, overrides) => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-argv-'))
    try {
      const bin = join(dir, 'codex')
      writeFileSync(bin, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n', { mode: 0o700 })
      const file = join(dir, 'overrides')
      writeFileSync(file, 'web_search="disabled"\n')
      const workspace = join(dir, 'workspace')
      mkdirSync(workspace)
      const run = spawnSync('bash', [resolve('scripts/codex-agent.sh'), '--run', bin, ...(overrides ? [file] : [])],
        { encoding: 'utf-8', cwd: workspace, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env } })
      expect(run.status, run.stderr).toBe(0)
      const argv = run.stdout.split('\n').filter(Boolean)
      expect(argv.length).toBe(2 * (Object.keys(env).length + (overrides ? 1 : 0)))
      argv.forEach((arg, i) => { if (i % 2 === 0) expect(['-m', '-c']).toContain(arg) })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
