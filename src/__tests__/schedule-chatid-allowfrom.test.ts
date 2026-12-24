// SCHEDCHATALLOW1208: the one narrowing of OWNEREXEC1109. A telegramChatId that is already in the Telegram allowFrom
// of the task's (resulting) agent needs no owner, on PUT and on POST; every other owner field and every other chat id
// keeps the owner gate (PUT 403) or the create refusal (POST 400). Fail closed on a missing/malformed access.json, an
// empty allowFrom, a non-string value, an unknown agent and a non-Telegram delivery provider.
//
// SANDBOX: PROJECT_ROOT (so agents/) is a throwaway directory, HOME is a throwaway directory (so
// SCHEDULED_TASKS_DIR), and TELEGRAM_STATE_DIR points the main agent's channel dir at a throwaway directory.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { safeRmTmp } from './helpers/safe-rm-tmp.js'

vi.mock('../web/schedule-registry.js', () => ({
  filterRegisteredTasks: <T,>(tasks: T[]) => tasks,
  backfillScheduledTaskRegistryOnce: () => ({ ran: false, registered: [] }),
  verifyScheduledTask: () => ({ ok: true }),
  describeVerdict: () => '',
  registerScheduledTask: () => 'test-hash',
  unregisterScheduledTask: () => true,
}))

const H = vi.hoisted(() => ({ root: '' }))
vi.mock('../config.js', async (orig) => {
  const a = await orig<typeof import('../config.js')>()
  return { ...a, PROJECT_ROOT: H.root, STORE_DIR: `${H.root}/store-dir`, CHANNEL_PROVIDER: 'telegram' }
})

const tmpHome = mkdtempSync(join(tmpdir(), 'sched-chat-home-'))
const tmpRoot = mkdtempSync(join(tmpdir(), 'sched-chat-root-'))
const tmpMainTg = mkdtempSync(join(tmpdir(), 'sched-chat-maintg-'))
H.root = tmpRoot
const realHome = process.env.HOME
const realTgState = process.env.TELEGRAM_STATE_DIR
process.env.HOME = tmpHome
process.env.TELEGRAM_STATE_DIR = tmpMainTg

type RouteContext = import('../web/routes/types.js').RouteContext
let io: typeof import('../web/scheduled-tasks-io.js')
let schedules: typeof import('../web/routes/schedules.js')
let db: typeof import('../db.js')
let MAIN = ''

beforeAll(async () => {
  process.env.NODE_ENV = 'test'
  db = await import('../db.js')
  db.initDatabase(':memory:')
  io = await import('../web/scheduled-tasks-io.js')
  schedules = await import('../web/routes/schedules.js')
  const config = await import('../config.js')
  if (config.PROJECT_ROOT !== tmpRoot) throw new Error('refusing to run: PROJECT_ROOT is not the temporary root')
  MAIN = config.MAIN_AGENT_ID
})
afterAll(() => {
  process.env.HOME = realHome
  if (realTgState === undefined) delete process.env.TELEGRAM_STATE_DIR
  else process.env.TELEGRAM_STATE_DIR = realTgState
  rmSync(tmpHome, { recursive: true, force: true })
  rmSync(tmpRoot, { recursive: true, force: true })
  rmSync(tmpMainTg, { recursive: true, force: true })
})

const TOKEN: RouteContext['auth'] = { kind: 'token' }
const SUB_AGENT: RouteContext['auth'] = { kind: 'token', agent: 'helper', tokenAgent: 'helper' }

type Handler = (ctx: RouteContext) => Promise<boolean>
async function call(handler: Handler, method: string, path: string, auth: RouteContext['auth'], body?: string) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body)]) as unknown as http.IncomingMessage
  req.headers = { 'content-type': 'application/json' }
  const out = { status: 0, body: '' }
  const res = {
    writeHead(s: number) { out.status = s; return res },
    setHeader() {},
    end(d?: string | Buffer) { if (d !== undefined) out.body += d.toString() },
  }
  const url = new URL(`http://127.0.0.1:3420${path}`)
  expect(await handler({ req, res: res as unknown as http.ServerResponse, path: url.pathname, method, url, auth, fedPeer: null })).toBe(true)
  return { status: out.status || 200, json: () => JSON.parse(out.body || '{}') as Record<string, unknown> }
}

const AGENT = 'proba-ugynok'
const OTHER = 'masik-ugynok'
const PAIRED = '111111'
const OTHER_PAIRED = '222222'
const MAIN_PAIRED = '333333'
const TASK = 'chat-allow-task'
const cfgPath = (t: string) => join(io.SCHEDULED_TASKS_DIR, t, 'task-config.json')
const cfgText = (t: string) => readFileSync(cfgPath(t), 'utf-8')
const cfg = (t: string) => JSON.parse(cfgText(t)) as Record<string, unknown>
const put = (t: string, auth: RouteContext['auth'], body: unknown) =>
  call(schedules.tryHandleSchedules, 'PUT', `/api/schedules/${t}`, auth, JSON.stringify(body))
const create = (auth: RouteContext['auth'], body: Record<string, unknown>) =>
  call(schedules.tryHandleSchedules, 'POST', '/api/schedules', auth, JSON.stringify({ description: 'd', prompt: 'p', schedule: '0 8 * * *', ...body }))

const agentTgDir = (a: string) => join(tmpRoot, 'agents', a, '.claude', 'channels', 'telegram')
function writeAccess(dir: string, content: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'access.json'), content)
}
function writeTask(extra: Record<string, unknown> = {}): void {
  mkdirSync(join(io.SCHEDULED_TASKS_DIR, TASK), { recursive: true })
  writeFileSync(join(io.SCHEDULED_TASKS_DIR, TASK, 'SKILL.md'), `---\nname: ${TASK}\ndescription: fixture\n---\n\nrun it\n`)
  writeFileSync(cfgPath(TASK), JSON.stringify({ schedule: '0 * * * *', agent: AGENT, enabled: true, ...extra }, null, 2))
}

beforeEach(() => {
  safeRmTmp(io.SCHEDULED_TASKS_DIR)
  rmSync(join(tmpRoot, 'agents'), { recursive: true, force: true })
  rmSync(join(tmpMainTg, 'access.json'), { force: true })
  writeAccess(agentTgDir(AGENT), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: [PAIRED], groups: { '-100999': {} } }))
  writeAccess(agentTgDir(OTHER), JSON.stringify({ allowFrom: [OTHER_PAIRED] }))
  writeAccess(tmpMainTg, JSON.stringify({ allowFrom: [MAIN_PAIRED] }))
  writeTask()
})

describe('PUT: a chat id already paired with the task agent needs no owner', () => {
  it('the shared token sets an allowFrom id: 200 and written', async () => {
    const r = await put(TASK, TOKEN, { telegramChatId: PAIRED })
    expect(r.status).toBe(200)
    expect(cfg(TASK).telegramChatId).toBe(PAIRED)
  })

  it('a sub-agent token too; the value is matched and written trimmed', async () => {
    expect((await put(TASK, SUB_AGENT, { telegramChatId: `  ${PAIRED} ` })).status).toBe(200)
    expect(cfg(TASK).telegramChatId).toBe(PAIRED)
  })

  it('changing one paired id to another paired id of the same agent passes', async () => {
    writeAccess(agentTgDir(AGENT), JSON.stringify({ allowFrom: [PAIRED, '444444'] }))
    writeTask({ telegramChatId: PAIRED })
    expect((await put(TASK, TOKEN, { telegramChatId: '444444' })).status).toBe(200)
    expect(cfg(TASK).telegramChatId).toBe('444444')
  })

  it('the lookup uses the resulting agent: moving the task to another agent and pinning ITS paired chat passes', async () => {
    expect((await put(TASK, TOKEN, { agent: OTHER, telegramChatId: OTHER_PAIRED })).status).toBe(200)
    expect(cfg(TASK)).toMatchObject({ agent: OTHER, telegramChatId: OTHER_PAIRED })
  })

  it("...and the previous agent's paired chat is refused after the move", async () => {
    const before = cfgText(TASK)
    expect((await put(TASK, TOKEN, { agent: OTHER, telegramChatId: PAIRED })).status).toBe(403)
    expect(cfgText(TASK)).toBe(before)
  })

  it('a main-agent task is checked against the main agent access.json', async () => {
    writeTask({ agent: MAIN })
    expect((await put(TASK, TOKEN, { telegramChatId: MAIN_PAIRED })).status).toBe(200)
    expect(cfg(TASK).telegramChatId).toBe(MAIN_PAIRED)
    expect((await put(TASK, TOKEN, { telegramChatId: PAIRED })).status).toBe(403)
  })

  it("channelProvider 'telegram' already stored keeps the exemption", async () => {
    writeTask({ channelProvider: 'telegram' })
    expect((await put(TASK, TOKEN, { telegramChatId: PAIRED })).status).toBe(200)
  })
})

describe('PUT: everything else keeps the owner gate (403, nothing written)', () => {
  const refused = async (body: Record<string, unknown>, fields?: string[]) => {
    const before = cfgText(TASK)
    const r = await put(TASK, TOKEN, body)
    expect(r.status).toBe(403)
    expect(r.json().code).toBe('owner_session_required')
    if (fields) expect(r.json().fields).toEqual(fields)
    expect(cfgText(TASK)).toBe(before)
  }

  it('an id not in allowFrom', async () => { await refused({ telegramChatId: '999999' }, ['telegramChatId']) })
  it('a group id (groups are not allowFrom)', async () => { await refused({ telegramChatId: '-100999' }, ['telegramChatId']) })
  it('a numeric value (non-string)', async () => { await refused({ telegramChatId: Number(PAIRED) }, ['telegramChatId']) })
  it('a prefix / substring of a paired id', async () => { await refused({ telegramChatId: PAIRED.slice(0, 3) }) })
  // The reverse direction: a longer id that CONTAINS a paired id (a supergroup-style -100 prefix, a suffix, both)
  // is a different chat. Pins the exact match: a substring/includes comparison would let these through.
  it.each([`-100${PAIRED}`, `${PAIRED}0`, `9${PAIRED}9`])('a longer id containing a paired id (%s)', async (id) => {
    await refused({ telegramChatId: id }, ['telegramChatId'])
  })

  it('missing access.json', async () => {
    rmSync(join(agentTgDir(AGENT), 'access.json'))
    await refused({ telegramChatId: PAIRED })
  })
  it('malformed access.json', async () => {
    writeAccess(agentTgDir(AGENT), '{not json')
    await refused({ telegramChatId: PAIRED })
  })
  it('allowFrom not an array', async () => {
    writeAccess(agentTgDir(AGENT), JSON.stringify({ allowFrom: PAIRED }))
    await refused({ telegramChatId: PAIRED })
  })
  it('empty allowFrom', async () => {
    writeAccess(agentTgDir(AGENT), JSON.stringify({ allowFrom: [] }))
    await refused({ telegramChatId: PAIRED })
  })
  it('an unknown agent (no agents/<name> dir, even if the body names it)', async () => {
    await refused({ agent: 'nincs-ilyen', telegramChatId: PAIRED })
  })

  it('a task stored with a non-telegram channelProvider', async () => {
    writeTask({ channelProvider: 'slack' })
    await refused({ telegramChatId: PAIRED }, ['telegramChatId'])
  })
  it('an agent whose own provider is not telegram (no channelProvider on the task)', async () => {
    writeFileSync(join(tmpRoot, 'agents', AGENT, 'agent-config.json'), JSON.stringify({ channelProvider: 'slack' }))
    await refused({ telegramChatId: PAIRED }, ['telegramChatId'])
  })
  it('the same body setting channelProvider: both fields are named (channelProvider stays gated)', async () => {
    await refused({ telegramChatId: PAIRED, channelProvider: 'telegram' }, ['channelProvider'])
    await refused({ telegramChatId: PAIRED, channelProvider: 'slack' }, ['telegramChatId', 'channelProvider'])
  })

  it.each([
    ['type', { type: 'command', command: 'echo hi' }, ['type', 'command']],
    ['timeoutMs', { timeoutMs: 1000 }, ['timeoutMs']],
    ['preCheck', { preCheck: 'x.sh' }, ['preCheck']],
    ['preCheckTimeoutSeconds', { preCheckTimeoutSeconds: 5 }, ['preCheckTimeoutSeconds']],
    ['targetSession', { targetSession: 'agent-other' }, ['targetSession']],
  ])('other owner field %s beside a paired chat id stays gated', async (_l, body, fields) => {
    await refused({ ...body, telegramChatId: PAIRED }, fields)
  })

  it("'none' handling unchanged: passes on the token", async () => {
    expect((await put(TASK, TOKEN, { telegramChatId: 'none' })).status).toBe(200)
    expect(cfg(TASK).telegramChatId).toBe('none')
  })
})

describe('POST: a paired chat id is written on create; any other keeps the 400', () => {
  it('create with an allowFrom id of the named agent: 200 and written', async () => {
    const r = await create(TOKEN, { name: 'new-paired', agent: AGENT, telegramChatId: PAIRED })
    expect(r.status).toBe(200)
    expect(cfg('new-paired')).toMatchObject({ agent: AGENT, telegramChatId: PAIRED })
  })

  it('create with no agent is the main agent: its allowFrom decides', async () => {
    expect((await create(TOKEN, { name: 'new-main', telegramChatId: MAIN_PAIRED })).status).toBe(200)
    expect(cfg('new-main').telegramChatId).toBe(MAIN_PAIRED)
    const r = await create(TOKEN, { name: 'new-main-bad', telegramChatId: PAIRED })
    expect(r.status).toBe(400)
  })

  it('create with an id not in allowFrom: 400 naming the field, no task directory', async () => {
    const r = await create(TOKEN, { name: 'new-unpaired', agent: AGENT, telegramChatId: '999999' })
    expect(r.status).toBe(400)
    expect(r.json().fields).toEqual(['telegramChatId'])
    expect(String(r.json().error)).toMatch(/^Creating a task does not set telegramChatId/)
    expect(existsSync(join(io.SCHEDULED_TASKS_DIR, 'new-unpaired'))).toBe(false)
  })

  it('create with a longer id containing a paired id (-100 prefix): 400, no task directory', async () => {
    const r = await create(TOKEN, { name: 'new-superstring', agent: AGENT, telegramChatId: `-100${PAIRED}` })
    expect(r.status).toBe(400)
    expect(r.json().fields).toEqual(['telegramChatId'])
    expect(existsSync(join(io.SCHEDULED_TASKS_DIR, 'new-superstring'))).toBe(false)
  })

  it('create with a missing access.json: 400', async () => {
    rmSync(join(agentTgDir(AGENT), 'access.json'))
    expect((await create(TOKEN, { name: 'new-noaccess', agent: AGENT, telegramChatId: PAIRED })).status).toBe(400)
  })

  it('create for an agent on another provider: 400', async () => {
    writeFileSync(join(tmpRoot, 'agents', AGENT, 'agent-config.json'), JSON.stringify({ channelProvider: 'discord' }))
    expect((await create(TOKEN, { name: 'new-discord', agent: AGENT, telegramChatId: PAIRED })).status).toBe(400)
  })

  it('a paired chat id does not unlock another unwritten owner field', async () => {
    const r = await create(TOKEN, { name: 'new-mixed', agent: AGENT, telegramChatId: PAIRED, preCheck: 'x.sh' })
    expect(r.status).toBe(400)
    expect(r.json().fields).toEqual(['preCheck'])
  })

  it("'none' on create unchanged: passes and is not written", async () => {
    expect((await create(TOKEN, { name: 'new-none', agent: AGENT, telegramChatId: 'none' })).status).toBe(200)
    expect(cfg('new-none').telegramChatId).toBeUndefined()
  })
})
