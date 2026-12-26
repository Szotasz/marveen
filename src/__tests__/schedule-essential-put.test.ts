// SCHEDESSENTIALPUT1223: the quota gate exempts a task marked `essential: true` from the soft defers
// (quota-gate.ts), but the PUT /api/schedules/<name> body went to writeScheduledTask, whose field list had no
// `essential`: the route answered 200 and the flag was never written (measured 2026-12-23 on a live install:
// 13 morning tasks the operator meant to mark essential stayed unmarked). These tests pin the write, the
// keep-on-omit merge, and the value check.
//
// SANDBOX: os.homedir() reads $HOME and SCHEDULED_TASKS_DIR is fixed at import, so HOME points at a throwaway
// directory BEFORE any module that reaches scheduled-tasks-io is imported (as schedule-once.test.ts does).

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { safeRmTmp } from './helpers/safe-rm-tmp.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../web/schedule-registry.js', () => ({
  filterRegisteredTasks: <T,>(tasks: T[]) => tasks,
  backfillScheduledTaskRegistryOnce: () => ({ ran: false, registered: [] }),
  verifyScheduledTask: () => ({ ok: true }),
  describeVerdict: () => '',
  registerScheduledTask: () => 'test-hash',
  unregisterScheduledTask: () => true,
}))

const tmpHome = mkdtempSync(join(tmpdir(), 'schedule-essential-home-'))
const realHome = process.env.HOME
process.env.HOME = tmpHome

let io: typeof import('../web/scheduled-tasks-io.js')
let route: typeof import('../web/routes/schedules.js')
let changeTypeProblem: typeof import('../web/schedule-change-approval.js')['changeTypeProblem']

beforeAll(async () => {
  ;(await import('../db.js')).initDatabase(':memory:')
  changeTypeProblem = (await import('../web/schedule-change-approval.js')).changeTypeProblem
  io = await import('../web/scheduled-tasks-io.js')
  route = await import('../web/routes/schedules.js')
})
afterAll(() => {
  process.env.HOME = realHome
  rmSync(tmpHome, { recursive: true, force: true })
})

const dirOf = (name: string) => join(io.SCHEDULED_TASKS_DIR, name)
const cfgOf = (name: string) => JSON.parse(readFileSync(join(dirOf(name), 'task-config.json'), 'utf-8')) as Record<string, unknown>

function fixture(name: string, config: Record<string, unknown>): void {
  mkdirSync(dirOf(name), { recursive: true })
  writeFileSync(join(dirOf(name), 'SKILL.md'), `---\nname: ${name}\ndescription: fixture\n---\n\nrun it\n`)
  writeFileSync(join(dirOf(name), 'task-config.json'), JSON.stringify(config, null, 2))
}

beforeEach(() => { safeRmTmp(io.SCHEDULED_TASKS_DIR) })

describe('PUT essential (SCHEDESSENTIALPUT1223)', () => {
  it('the sandbox holds', () => {
    expect(io.SCHEDULED_TASKS_DIR.startsWith(tmpHome)).toBe(true)
  })

  it('essential: true is written and read back by the runner-side reader', () => {
    fixture('reggeli', { schedule: '0 8 * * *', agent: 'marveen', enabled: true, type: 'heartbeat' })
    const r = route.applyScheduleUpdate('reggeli', { essential: true }, 'api:update')
    expect(r.status).toBe(200)
    expect(cfgOf('reggeli').essential).toBe(true)
    expect(io.readScheduledTask('reggeli')?.essential).toBe(true)
  })

  it('essential: false clears it', () => {
    fixture('reggeli', { schedule: '0 8 * * *', enabled: true, essential: true })
    expect(route.applyScheduleUpdate('reggeli', { essential: false }, 'api:update').status).toBe(200)
    expect(cfgOf('reggeli').essential).toBe(false)
    expect(io.readScheduledTask('reggeli')?.essential).toBe(false)
  })

  it('a PUT that leaves essential out keeps the stored value', () => {
    fixture('reggeli', { schedule: '0 8 * * *', enabled: true, essential: true })
    expect(route.applyScheduleUpdate('reggeli', { schedule: '5 8 * * *' }, 'api:update').status).toBe(200)
    expect(cfgOf('reggeli').essential).toBe(true)
    expect(cfgOf('reggeli').schedule).toBe('5 8 * * *')
  })

  it('a non-boolean essential is refused by the value check, nothing written', () => {
    for (const bad of ['true', 1, null, {}]) {
      const p = route.scheduleUpdateProblem({ essential: bad } as unknown as Parameters<typeof route.scheduleUpdateProblem>[0])
      expect(p, String(bad)).toEqual({ status: 400, error: 'essential must be true or false' })
    }
    expect(route.scheduleUpdateProblem({ essential: true })).toBeNull()
    expect(route.scheduleUpdateProblem({ essential: false })).toBeNull()
  })

  it('essential is not an owner field (a bearer PUT may set it, like skipIfBusy)', () => {
    expect((route.SCHEDULE_OWNER_FIELDS as readonly string[]).includes('essential')).toBe(false)
  })
})

// The route itself (review k773 N1): the create used to drop `essential` behind a 200 as the update did.
async function call(method: string, path: string, body?: unknown): Promise<number> {
  const req = new EventEmitter() as never as import('../web/routes/types.js').RouteContext['req'] & { destroy(): void }
  ;(req as unknown as { headers: Record<string, string> }).headers = {}
  ;(req as { destroy(): void }).destroy = () => {}
  const state = { statusCode: 0 }
  const res = { writeHead(code: number) { state.statusCode = code; return res }, end() {}, setHeader() {} } as never
  process.nextTick(() => {
    if (body !== undefined) (req as unknown as EventEmitter).emit('data', Buffer.from(JSON.stringify(body)))
    ;(req as unknown as EventEmitter).emit('end')
  })
  const ctx = { req, res, path, method, url: new URL(`http://localhost${path}`), fedPeer: null, auth: { kind: 'token', agent: 'ops-agent' } } as never
  expect(await route.tryHandleSchedules(ctx)).toBe(true)
  return state.statusCode
}

describe('the schedules route carries essential (SCHEDESSENTIALPUT1223, k773 N1)', () => {
  it('POST create with essential: true writes it', async () => {
    mkdirSync(io.SCHEDULED_TASKS_DIR, { recursive: true })
    expect(await call('POST', '/api/schedules', { name: 'uj-alap', prompt: 'x', schedule: '0 8 * * *', type: 'heartbeat', essential: true })).toBe(200)
    expect(cfgOf('uj-alap').essential).toBe(true)
  })
  it('POST create without it writes no essential key (unchanged shape)', async () => {
    mkdirSync(io.SCHEDULED_TASKS_DIR, { recursive: true })
    expect(await call('POST', '/api/schedules', { name: 'uj-nelkul', prompt: 'x', schedule: '0 8 * * *' })).toBe(200)
    expect('essential' in cfgOf('uj-nelkul')).toBe(false)
  })
  it('POST create with a non-boolean essential is 400 and creates nothing', async () => {
    mkdirSync(io.SCHEDULED_TASKS_DIR, { recursive: true })
    expect(await call('POST', '/api/schedules', { name: 'uj-rossz', prompt: 'x', schedule: '0 8 * * *', essential: 'true' })).toBe(400)
    expect(io.readScheduledTask('uj-rossz')).toBeFalsy()
  })
  it('PUT through the route writes it, and a bad value is 400', async () => {
    fixture('meglevo', { schedule: '0 8 * * *', enabled: true, type: 'heartbeat' })
    expect(await call('PUT', '/api/schedules/meglevo', { essential: true })).toBe(200)
    expect(cfgOf('meglevo').essential).toBe(true)
    expect(await call('PUT', '/api/schedules/meglevo', { essential: 1 })).toBe(400)
    expect(cfgOf('meglevo').essential).toBe(true)
  })
})

describe('schedule_change proposals accept essential as a boolean (k773 N2)', () => {
  it('a boolean passes, anything else is refused by type', () => {
    expect(changeTypeProblem({ essential: true })).toBeNull()
    expect(changeTypeProblem({ essential: false })).toBeNull()
    expect(changeTypeProblem({ essential: 'true' })).toBe('essential must be true or false')
    expect(changeTypeProblem({ essential: null })).toBe('essential cannot be null')
  })
})
