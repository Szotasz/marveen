// Action log (#2838): the writers at the system of record. The schedules route records create / update / enable /
// disable / delete, and the reflog sweep records every move of the main branch, once.
//
// SANDBOX: SCHEDULED_TASKS_DIR is fixed at import from $HOME, so HOME points at a throwaway directory BEFORE the
// route module is imported; the DB is in memory.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { safeRmTmp } from './helpers/safe-rm-tmp.js'
import { initDatabase, listActionLog, getDb } from '../db.js'
import { recordAction, readBranchReflog, sweepBranchReflog } from '../action-log.js'

vi.mock('../web/schedule-registry.js', () => ({
  filterRegisteredTasks: <T,>(tasks: T[]) => tasks,
  backfillScheduledTaskRegistryOnce: () => ({ ran: false, registered: [] }),
  verifyScheduledTask: () => ({ ok: true }),
  describeVerdict: () => '',
  registerScheduledTask: () => 'test-hash',
  unregisterScheduledTask: () => true,
}))

const tmpHome = mkdtempSync(join(tmpdir(), 'action-log-home-'))
const realHome = process.env.HOME
process.env.HOME = tmpHome

let io: typeof import('../web/scheduled-tasks-io.js')
let route: typeof import('../web/routes/schedules.js')

beforeAll(async () => {
  initDatabase(':memory:')
  io = await import('../web/scheduled-tasks-io.js')
  route = await import('../web/routes/schedules.js')
})
afterAll(() => {
  process.env.HOME = realHome
  rmSync(tmpHome, { recursive: true, force: true })
})
beforeEach(() => { getDb().exec('DELETE FROM action_log') })

async function call(method: string, path: string, body?: unknown, agent = 'ops-agent'): Promise<number> {
  const req = new EventEmitter() as never as import('../web/routes/types.js').RouteContext['req'] & { destroy(): void }
  ;(req as unknown as { headers: Record<string, string> }).headers = {}
  ;(req as { destroy(): void }).destroy = () => {}
  const state = { statusCode: 0 }
  const res = { writeHead(code: number) { state.statusCode = code; return res }, end() {}, setHeader() {} } as never
  process.nextTick(() => {
    if (body !== undefined) (req as unknown as EventEmitter).emit('data', Buffer.from(JSON.stringify(body)))
    ;(req as unknown as EventEmitter).emit('end')
  })
  const ctx = { req, res, path, method, url: new URL(`http://localhost${path}`), fedPeer: null, auth: { kind: 'token', agent } } as never
  expect(await route.tryHandleSchedules(ctx)).toBe(true)
  return state.statusCode
}

const rows = () => listActionLog(50).reverse().map((r) => ({ ...r, keys: JSON.parse(r.keys) as Record<string, string> }))

describe('action log: the schedules route is a writer', () => {
  it('records create, update, disable, enable and delete, with the schedule name and the calling agent', async () => {
    safeRmTmp(io.SCHEDULED_TASKS_DIR)
    mkdirSync(io.SCHEDULED_TASKS_DIR, { recursive: true })
    expect(await call('POST', '/api/schedules', { name: 'al-task', prompt: 'do it', schedule: '0 * * * *', agent: 'ops-agent' })).toBe(200)
    expect(await call('PUT', '/api/schedules/al-task', { schedule: '5 * * * *' })).toBe(200)
    expect(await call('POST', '/api/schedules/al-task/toggle')).toBe(200)
    expect(await call('POST', '/api/schedules/al-task/toggle')).toBe(200)
    expect(await call('DELETE', '/api/schedules/al-task')).toBe(200)
    const r = rows()
    expect(r.map((x) => x.keys.action)).toEqual(['create', 'update', 'disable', 'enable', 'delete'])
    for (const x of r) {
      expect(x.type).toBe('schedule')
      expect(x.keys.schedule).toBe('al-task')
      expect(x.agent_id).toBe('ops-agent')
    }
    expect(r[0].summary).toContain('0 * * * *')
    expect(r[1].summary).toContain('schedule')
  })

  it('writes nothing for a refused change', async () => {
    expect(await call('PUT', '/api/schedules/no-such-task', { schedule: '5 * * * *' })).toBe(404)
    expect(await call('POST', '/api/schedules', { name: 'bad-cron', prompt: 'x', schedule: 'not a cron' })).toBe(400)
    expect(rows()).toEqual([])
  })
})

describe('action log: rows', () => {
  it('a dedup key makes the second insert a no-op; without one every call is a new row', () => {
    expect(recordAction('t', 's', { k: 'v' }, null, { dedup: 'd1' })).toBe(true)
    expect(recordAction('t', 's', { k: 'v' }, null, { dedup: 'd1' })).toBe(false)
    expect(recordAction('t', 's')).toBe(true)
    expect(recordAction('t', 's')).toBe(true)
    expect(rows()).toHaveLength(3)
  })
})

describe('action log: main-branch reflog sweep', () => {
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { stdio: ['ignore', 'pipe', 'ignore'] })

  it('records each move of main once, with the sha and git\'s subject, and ignores other branches', () => {
    const repo = mkdtempSync(join(tmpdir(), 'action-log-repo-'))
    try {
      git(repo, 'init', '-q', '-b', 'main')
      writeFileSync(join(repo, 'a'), '1'); git(repo, 'add', 'a'); git(repo, 'commit', '-q', '-m', 'first')
      git(repo, 'switch', '-q', '-c', 'side')
      writeFileSync(join(repo, 'b'), '2'); git(repo, 'add', 'b'); git(repo, 'commit', '-q', '-m', 'on side')
      git(repo, 'switch', '-q', 'main')
      git(repo, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side')
      const head = git(repo, 'rev-parse', 'main').toString().trim()

      expect(readBranchReflog(repo)).toHaveLength(2)
      expect(sweepBranchReflog(repo)).toBe(2)
      expect(sweepBranchReflog(repo)).toBe(0)
      const r = rows()
      expect(r.map((x) => x.type)).toEqual(['git_main', 'git_main'])
      expect(r[1].keys.sha).toBe(head)
      expect(r[1].summary).toContain('merge side')
      expect(r.some((x) => x.summary.includes('on side'))).toBe(false)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('a directory that is not a git checkout gives no rows and no error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'action-log-nogit-'))
    try {
      expect(sweepBranchReflog(dir)).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
