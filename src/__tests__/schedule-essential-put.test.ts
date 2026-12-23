// SCHEDESSENTIALPUT1223: the quota gate exempts a task marked `essential: true` from the soft defers
// (quota-gate.ts), but the PUT /api/schedules/<name> body went to writeScheduledTask, whose field list had no
// `essential`: the route answered 200 and the flag was never written (measured 2026-12-23 on a live install:
// 13 morning tasks the operator meant to mark essential stayed unmarked). These tests pin the write, the
// keep-on-omit merge, and the value check.
//
// SANDBOX: os.homedir() reads $HOME and SCHEDULED_TASKS_DIR is fixed at import, so HOME points at a throwaway
// directory BEFORE any module that reaches scheduled-tasks-io is imported (as schedule-once.test.ts does).

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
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

beforeAll(async () => {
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
