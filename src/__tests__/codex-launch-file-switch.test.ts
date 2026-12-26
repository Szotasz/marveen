// CODEXRELAYFILES1224: the launch file of an overrides agent goes away when the owner switches the agent to something else.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RouteContext } from '../web/routes/types.js'

// The overrides identity takes no dot in the agent folder's path, so this one is not under the repo like the other route tests'.
const sandbox = mkdtempSync(join(tmpdir(), 'codex-launch-switch-'))
const store = join(sandbox, 'store')
mkdirSync(store)
mkdirSync(join(sandbox, '.git'))
vi.mock('../config.js', async original => ({
  ...await original<typeof import('../config.js')>(), PROJECT_ROOT: sandbox, STORE_DIR: join(sandbox, 'store'),
}))
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(), homedir: () => join(sandbox, 'test-home'),
}))
vi.mock('../db.js', async original => ({
  ...await original<typeof import('../db.js')>(), countDashboardUsers: () => 0,
}))
vi.mock('../web/agent-process.js', async original => ({
  ...await original<typeof import('../web/agent-process.js')>(),
  isAgentRunning: () => false, agentHasChannel: () => false,
}))

const { tryHandleAgents } = await import('../web/routes/agents.js')
const { agentDir, readAgentEngineConfig } = await import('../web/agent-config.js')
const { codexLaunchFilePath } = await import('../web/agent-engine.js')
const { logger } = await import('../logger.js')
const { seedAgentConfig } = await import('./helpers/engine-boundary-seed.js')
afterAll(() => rmSync(sandbox, { recursive: true, force: true }))

const NAME = 'pilot'
const file = codexLaunchFilePath(NAME)
// The API takes this switch only with the Codex fields cleared.
const TO_CLAUDE = { engine: 'claude', codexIdentity: null, codexSandbox: null }

async function put(body: Record<string, unknown>): Promise<number> {
  const path = `/api/agents/${NAME}`
  const req = new EventEmitter() as unknown as RouteContext['req']
  Object.assign(req, { headers: {}, url: path })
  let status = 0
  const res = { writeHead(code: number) { status = code; return res }, end() {}, setHeader() {} }
  process.nextTick(() => {
    ;(req as unknown as EventEmitter).emit('data', Buffer.from(JSON.stringify(body)))
    ;(req as unknown as EventEmitter).emit('end')
  })
  await tryHandleAgents({ req, res, path, method: 'PUT', url: new URL(path, 'http://localhost'), auth: { kind: 'session' } } as unknown as RouteContext, sandbox)
  return status
}

describe('the launch file of an overrides agent', () => {
  beforeEach(async () => {
    rmSync(file, { recursive: true, force: true })
    seedAgentConfig(agentDir(NAME), NAME, store, { engine: 'codex', codexConfigDir: join(sandbox, 'codex-home'), codexIdentity: 'overrides', codexSandbox: 'relay' })
    // A save that stays on overrides writes it.
    expect(await put({ codexSandbox: 'full-access' })).toBe(200)
    expect(readFileSync(file, 'utf-8')).toContain('sandbox_mode="danger-full-access"')
  })

  it('stays while the agent stays on overrides', async () => {
    expect(await put({ codexSandbox: 'relay' })).toBe(200)
    expect(readFileSync(file, 'utf-8')).toContain('sandbox_mode="workspace-write"')
    expect(await put({ codexModel: 'gpt-x' })).toBe(200)
    expect(existsSync(file)).toBe(true)
  })

  it.each([
    ['the seat identity', { codexIdentity: 'seat' }, 'codex'],
    ['Claude', TO_CLAUDE, 'claude'],
  ])('goes with a switch to %s', async (_what, change, engine) => {
    expect(await put(change)).toBe(200)
    expect(readAgentEngineConfig(NAME)).toMatchObject({ engine, codexIdentity: 'seat' })
    expect(existsSync(file)).toBe(false)
  })

  it('a link in its place is removed, not followed', async () => {
    const target = join(sandbox, 'target')
    writeFileSync(target, 'kept')
    rmSync(file)
    symlinkSync(target, file)
    expect(await put(TO_CLAUDE)).toBe(200)
    expect(lstatSync(file, { throwIfNoEntry: false })).toBeUndefined()
    expect(readFileSync(target, 'utf-8')).toBe('kept')
  })

  it('what cannot be removed is logged, and the switch stands', async () => {
    rmSync(file)
    mkdirSync(file)
    const logged = vi.spyOn(logger, 'error')
    expect(await put(TO_CLAUDE)).toBe(200)
    expect(readAgentEngineConfig(NAME).engine).toBe('claude')
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ name: NAME }), 'Codex launch file not removed after the engine switch')
    logged.mockRestore()
  })
})
