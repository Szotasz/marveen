// TASKRUNSWINDOW1214: GET /api/task-runs -- every scheduled task's runs inside a
// time window, oldest first, with `truncated` when the window held more rows than
// the limit. These tests pin the DB function (listTaskRunsInWindow), the query
// parser (parseTaskRunsQuery), the route branch in tryHandleSchedules, and the
// agent-token allowlist entry.
//
// Hermetic: the database is ':memory:', and HOME points at a temp dir BEFORE the
// modules load, because SCHEDULED_TASKS_DIR is computed from os.homedir() at
// import (the schedules-list-without-prompt test's pattern).
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { RouteContext } from '../web/routes/types.js'

const tmpHome = mkdtempSync(join(tmpdir(), 'task-runs-window-home-'))
const realHome = process.env.HOME
process.env.HOME = tmpHome

let db: typeof import('../db.js')
let routes: typeof import('../web/routes/schedules.js')
let io: typeof import('../web/scheduled-tasks-io.js')
let gate: typeof import('../web/auth-gate.js')

// A fixed, recent base (seconds). Rows are inserted directly with explicit ts
// (milliseconds, as task_runs stores them), so the boundaries are exact.
const BASE_S = 1_765_000_000
const BASE_MS = BASE_S * 1000

function clearRuns(): void {
  db.getDb().prepare('DELETE FROM task_runs').run()
}

function insertRun(name: string, tsMs: number, status = 'fired', agent = 'dani', completedAt: number | null = null, outcome: string | null = null): number {
  const info = db.getDb()
    .prepare('INSERT INTO task_runs (name, agent, ts, status, completed_at, outcome) VALUES (?, ?, ?, ?, ?, ?)')
    .run(name, agent, tsMs, status, completedAt, outcome)
  return Number(info.lastInsertRowid)
}

async function call(method: string, pathAndQuery: string): Promise<{ handled: boolean; status: number; body: any }> {
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = {
    writeHead(status: number) { out.status = status; return res },
    setHeader() { return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
  }
  const req: any = Readable.from([])
  req.headers = {}
  const url = new URL(`http://localhost:3420${pathAndQuery}`)
  const handled = await routes.tryHandleSchedules({ req, res, path: url.pathname, method, url } as RouteContext)
  return { handled, status: out.status, body: out.body }
}

const get = (q: string) => call('GET', `/api/task-runs${q}`)

beforeAll(async () => {
  process.env.NODE_ENV = 'test'
  db = await import('../db.js')
  db.initDatabase(':memory:')
  io = await import('../web/scheduled-tasks-io.js')
  routes = await import('../web/routes/schedules.js')
  gate = await import('../web/auth-gate.js')
  // the dynamic imports load db.ts and the whole schedules route graph: on a
  // loaded machine that alone passed the 10 s default hook timeout (measured)
}, 60_000)

afterAll(() => {
  process.env.HOME = realHome
  rmSync(tmpHome, { recursive: true, force: true })
})

beforeEach(() => clearRuns())

describe('listTaskRunsInWindow (db)', () => {
  it('includes ts == since and excludes ts == until (half-open window)', () => {
    insertRun('a', BASE_MS - 1)
    insertRun('a', BASE_MS)            // == since: in
    insertRun('a', BASE_MS + 5_000)
    insertRun('a', BASE_MS + 10_000)   // == until: out
    const r = db.listTaskRunsInWindow(BASE_MS, BASE_MS + 10_000, null, 100)
    expect(r.runs.map(x => x.ts)).toEqual([BASE_MS, BASE_MS + 5_000])
    expect(r.truncated).toBe(false)
  })

  it('without until: everything from since on', () => {
    insertRun('a', BASE_MS - 1)
    insertRun('a', BASE_MS)
    insertRun('a', BASE_MS + 999_999_000)
    const r = db.listTaskRunsInWindow(BASE_MS, null, null, 100)
    expect(r.runs.map(x => x.ts)).toEqual([BASE_MS, BASE_MS + 999_999_000])
  })

  it('returns rows oldest first, whatever the insert order; equal ts by id', () => {
    insertRun('c', BASE_MS + 3_000)
    insertRun('a', BASE_MS + 1_000)
    const tieFirst = insertRun('tie-1', BASE_MS + 2_000)
    const tieSecond = insertRun('tie-2', BASE_MS + 2_000)
    expect(tieFirst).toBeLessThan(tieSecond)
    const r = db.listTaskRunsInWindow(BASE_MS, null, null, 100)
    expect(r.runs.map(x => x.name)).toEqual(['a', 'tie-1', 'tie-2', 'c'])
  })

  it('filters by name exactly', () => {
    insertRun('napi-kor', BASE_MS + 1)
    insertRun('napi-kor-2', BASE_MS + 2)
    insertRun('masik', BASE_MS + 3)
    const r = db.listTaskRunsInWindow(BASE_MS, null, 'napi-kor', 100)
    expect(r.runs.map(x => x.name)).toEqual(['napi-kor'])
  })

  it('truncated: true when the window holds more than limit, and the first <limit> rows come back', () => {
    for (let i = 0; i < 5; i++) insertRun('a', BASE_MS + i * 1000)
    const r = db.listTaskRunsInWindow(BASE_MS, null, null, 3)
    expect(r.truncated).toBe(true)
    expect(r.runs.map(x => x.ts)).toEqual([BASE_MS, BASE_MS + 1000, BASE_MS + 2000])
  })

  it('truncated: false when the window holds exactly limit rows, or fewer', () => {
    for (let i = 0; i < 3; i++) insertRun('a', BASE_MS + i * 1000)
    expect(db.listTaskRunsInWindow(BASE_MS, null, null, 3)).toMatchObject({ truncated: false })
    expect(db.listTaskRunsInWindow(BASE_MS, null, null, 3).runs).toHaveLength(3)
    expect(db.listTaskRunsInWindow(BASE_MS, null, null, 4)).toMatchObject({ truncated: false })
  })

  it('returns the documented row shape; NULL completed_at/outcome come back as null', () => {
    insertRun('a', BASE_MS, 'skipped-precheck', 'agent-a', BASE_MS + 10, 'done')
    insertRun('b', BASE_MS + 1, 'fired', 'agent-a', null, null)
    const r = db.listTaskRunsInWindow(BASE_MS, null, null, 10)
    expect(r.runs[0]).toEqual({ ts: BASE_MS, name: 'a', status: 'skipped-precheck', agent: 'agent-a', completed_at: BASE_MS + 10, outcome: 'done' })
    expect(r.runs[1]).toEqual({ ts: BASE_MS + 1, name: 'b', status: 'fired', agent: 'agent-a', completed_at: null, outcome: null })
  })

  it('sees rows written by the real writer (appendTaskRun)', () => {
    const before = Date.now()
    db.appendTaskRun('irt-kor', 'dani', 'skipped-precheck')
    const r = db.listTaskRunsInWindow(before, null, 'irt-kor', 10)
    expect(r.runs).toHaveLength(1)
    expect(r.runs[0].status).toBe('skipped-precheck')
  })
})

describe('parseTaskRunsQuery', () => {
  const p = (q: string) => routes.parseTaskRunsQuery(new URLSearchParams(q))

  it('converts seconds to milliseconds and applies defaults', () => {
    expect(p(`since=${BASE_S}`)).toEqual({ sinceMs: BASE_MS, untilMs: null, name: null, limit: 1000 })
    expect(p(`since=${BASE_S}&until=${BASE_S + 60}&name=napi.kor_1-x&limit=5000`))
      .toEqual({ sinceMs: BASE_MS, untilMs: (BASE_S + 60) * 1000, name: 'napi.kor_1-x', limit: 5000 })
    expect(p(`since=${BASE_S}&limit=1`)).toMatchObject({ limit: 1 })
    expect(routes.TASK_RUNS_DEFAULT_LIMIT).toBe(1000)
    expect(routes.TASK_RUNS_MAX_LIMIT).toBe(5000)
  })

  it('accepts since of 1 and 12 digits, refuses 13 (milliseconds by mistake)', () => {
    expect(p('since=0')).toMatchObject({ sinceMs: 0 })
    expect(p('since=999999999999')).toMatchObject({ sinceMs: 999999999999000 })
    expect('error' in p('since=1765000000000')).toBe(true)
  })

  it.each([
    ['missing since', ''],
    ['empty since', 'since='],
    ['non-numeric since', 'since=abc'],
    ['negative since', 'since=-1'],
    ['fractional since', 'since=1.5'],
    ['bad until', `since=${BASE_S}&until=x`],
    ['until == since', `since=${BASE_S}&until=${BASE_S}`],
    ['until < since', `since=${BASE_S}&until=${BASE_S - 1}`],
    ['bad name (slash)', `since=${BASE_S}&name=a/b`],
    ['bad name (leading dot)', `since=${BASE_S}&name=.x`],
    ['bad name (empty)', `since=${BASE_S}&name=`],
    ['bad name (101 chars)', `since=${BASE_S}&name=${'a'.repeat(101)}`],
    ['limit 0', `since=${BASE_S}&limit=0`],
    ['limit 5001', `since=${BASE_S}&limit=5001`],
    ['limit not a number', `since=${BASE_S}&limit=ten`],
    ['limit negative', `since=${BASE_S}&limit=-5`],
    ['unknown parameter', `since=${BASE_S}&agent=dani`],
    ['unknown parameter (typo of until)', `since=${BASE_S}&untill=${BASE_S + 1}`],
  ])('%s is an error', (_label, q) => {
    expect('error' in p(q)).toBe(true)
  })

  it('a 100-char name is still accepted (the upper bound)', () => {
    expect(p(`since=${BASE_S}&name=${'a'.repeat(100)}`)).toMatchObject({ name: 'a'.repeat(100) })
  })
})

describe('GET /api/task-runs (route)', () => {
  it('answers {since, until, name, limit, truncated, runs}, since/until in seconds, ts in ms as stored', async () => {
    insertRun('a', BASE_MS - 1)
    insertRun('a', BASE_MS)
    insertRun('b', BASE_MS + 30_000)
    insertRun('a', BASE_MS + 60_000)   // == until: out
    const r = await get(`?since=${BASE_S}&until=${BASE_S + 60}`)
    expect(r.handled).toBe(true)
    expect(r.status).toBe(200)
    expect(Object.keys(r.body).sort()).toEqual(['limit', 'name', 'runs', 'since', 'truncated', 'until'])
    expect(r.body.since).toBe(BASE_S)
    expect(r.body.until).toBe(BASE_S + 60)
    expect(r.body.name).toBeNull()
    expect(r.body.limit).toBe(1000)
    expect(r.body.truncated).toBe(false)
    expect(r.body.runs.map((x: any) => [x.name, x.ts])).toEqual([['a', BASE_MS], ['b', BASE_MS + 30_000]])
  })

  it('without until: until is null in the answer', async () => {
    insertRun('a', BASE_MS)
    const r = await get(`?since=${BASE_S}`)
    expect(r.status).toBe(200)
    expect(r.body.until).toBeNull()
    expect(r.body.runs).toHaveLength(1)
  })

  it('name and limit filter; truncated true when more rows than limit', async () => {
    for (let i = 0; i < 4; i++) insertRun('napi-kor', BASE_MS + i)
    insertRun('masik', BASE_MS + 2)
    const r = await get(`?since=${BASE_S}&name=napi-kor&limit=2`)
    expect(r.status).toBe(200)
    expect(r.body.name).toBe('napi-kor')
    expect(r.body.limit).toBe(2)
    expect(r.body.truncated).toBe(true)
    expect(r.body.runs.map((x: any) => x.ts)).toEqual([BASE_MS, BASE_MS + 1])
    const all = await get(`?since=${BASE_S}&name=napi-kor&limit=4`)
    expect(all.body.truncated).toBe(false)
    expect(all.body.runs).toHaveLength(4)
  })

  it('returns oldest first', async () => {
    insertRun('z', BASE_MS + 3)
    insertRun('y', BASE_MS + 1)
    insertRun('x', BASE_MS + 2)
    const r = await get(`?since=${BASE_S}`)
    expect(r.body.runs.map((x: any) => x.name)).toEqual(['y', 'x', 'z'])
  })

  it.each([
    ['missing since', ''],
    ['bad since', '?since=abc'],
    ['since in milliseconds (13 digits)', `?since=${BASE_MS}`],
    ['until == since', `?since=${BASE_S}&until=${BASE_S}`],
    ['until < since', `?since=${BASE_S}&until=${BASE_S - 10}`],
    ['bad name', `?since=${BASE_S}&name=..%2Fx`],
    ['limit 0', `?since=${BASE_S}&limit=0`],
    ['limit 5001', `?since=${BASE_S}&limit=5001`],
    ['limit not a number', `?since=${BASE_S}&limit=1e3`],
    ['unknown parameter', `?since=${BASE_S}&status=fired`],
  ])('%s: 400 with an error, handled by this branch', async (_label, q) => {
    insertRun('a', BASE_MS)
    const r = await get(q)
    expect(r.handled).toBe(true)
    expect(r.status).toBe(400)
    expect(typeof r.body.error).toBe('string')
    expect(r.body.runs).toBeUndefined()
  })

  it('is GET only: POST /api/task-runs is not this branch', async () => {
    const r = await call('POST', `/api/task-runs?since=${BASE_S}`)
    expect(r.handled).toBe(false)
    expect(r.status).toBe(0)
  })

  it('an exact path: /api/task-runs/ and /api/task-runs/x are not this branch', async () => {
    for (const path of ['/api/task-runs/', '/api/task-runs/x']) {
      const r = await call('GET', `${path}?since=${BASE_S}`)
      expect(r.handled, path).toBe(false)
    }
  })

  it('/api/schedules/<name>/runs keeps its own answer (a plain array, newest first), not the window shape', async () => {
    io.writeScheduledTask('ablak-proba', { description: 'proba', prompt: 'x', schedule: '5 4 * * *', agent: 'dani', enabled: true })
    insertRun('ablak-proba', BASE_MS)
    insertRun('ablak-proba', BASE_MS + 1000)
    const r = await call('GET', `/api/schedules/ablak-proba/runs?since=${BASE_S}`)
    expect(r.handled).toBe(true)
    expect(r.status).toBe(200)
    expect(Array.isArray(r.body)).toBe(true)
    expect(r.body.map((x: any) => x.ts)).toEqual([BASE_MS + 1000, BASE_MS])
    const missing = await call('GET', '/api/schedules/nincs-ilyen-kor/runs')
    expect(missing.status).toBe(404)
  })

  it('a task literally named "runs" still resolves under /api/schedules/runs/runs', async () => {
    io.writeScheduledTask('runs', { description: 'proba', prompt: 'x', schedule: '5 4 * * *', agent: 'dani', enabled: true })
    insertRun('runs', BASE_MS)
    const r = await call('GET', '/api/schedules/runs/runs')
    expect(r.status).toBe(200)
    expect(Array.isArray(r.body)).toBe(true)
    expect(r.body).toHaveLength(1)
  })
})

describe('agent-token allowlist (auth-gate)', () => {
  it('allows GET (and HEAD) /api/task-runs', () => {
    expect(gate.isAgentAllowed('/api/task-runs', 'GET')).toBe(true)
    expect(gate.isAgentAllowed('/api/task-runs', 'HEAD')).toBe(true)
    expect(gate.AGENT_TOKEN_ALLOWLIST.some(e => e.methods.includes('GET') && e.pattern.test('/api/task-runs'))).toBe(true)
  })

  it('does not allow a write to /api/task-runs', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(gate.isAgentAllowed('/api/task-runs', m), m).toBe(false)
    }
  })

  it('the entry is exact: no sub-path, no look-alike prefix', () => {
    expect(gate.isAgentAllowed('/api/task-runs/x', 'GET')).toBe(false)
    expect(gate.isAgentAllowed('/api/task-runsx', 'GET')).toBe(false)
  })
})
