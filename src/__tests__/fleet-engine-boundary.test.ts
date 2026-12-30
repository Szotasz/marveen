// CODEXCONFHATAR1212 (Dani C5): a fleet export carries an agent's engine boundary from the store record, never from
// the agent's own agent-config.json, and an import never writes a boundary key into that file: the record goes to the
// store, and a full-access value stays pending until the owner confirms it. Same recording fakes as
// team-notes-fleet-transfer.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const writes = vi.hoisted(() => [] as { path: string; content: string }[])
const records = vi.hoisted(() => [] as { name: string; record: unknown }[])
const agentFile = vi.hoisted(() => ({ content: '{}' }))

vi.mock('../db.js', () => ({
  getDb: () => ({
    prepare: () => ({ all: () => [], get: () => null, run: () => ({ changes: 1 }) }),
    transaction: (fn: Function) => fn,
  }),
  backfillEmbeddings: () => Promise.resolve(),
  initDatabase: () => {},
}))
vi.mock('../web/agent-config.js', () => ({
  AGENTS_BASE_DIR: '/mock/agents',
  listAgentNames: () => ['pilot'],
  agentDir: (name: string) => `/mock/agents/${name}`,
  readJsonObjectForWrite: () => ({}),
}))
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  return {
    ...real,
    existsSync: () => false, mkdirSync: () => undefined, unlinkSync: () => undefined, rmSync: () => undefined, readdirSync: () => [],
    readFileSync: (path: string, ...rest: unknown[]) => path === '/mock/agents/pilot/agent-config.json'
      ? agentFile.content
      : (real.readFileSync as (...a: unknown[]) => unknown)(path, ...rest),
  }
})
vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: vi.fn((path: string, content: string) => { writes.push({ path, content }) }),
  MCP_JSON_MODE: 0o600,
}))
vi.mock('../web/scheduled-tasks-io.js', () => ({ SCHEDULED_TASKS_DIR: '/mock/tasks' }))
vi.mock('../config.js', () => ({
  PROJECT_ROOT: '/mock/project', STORE_DIR: '/mock/store', MAIN_AGENT_ID: 'marveen', BOT_NAME: 'Marveen',
  BRAND_NAME: 'Marveen', OWNER_NAME: 'Owner', CHANNEL_PROVIDER: 'telegram', RESERVED_AGENT_IDS: [],
}))
vi.mock('../web/vault-bindings.js', () => ({ getBindings: () => [] }))
vi.mock('../env.js', () => ({ updateEnvFile: vi.fn(), readEnvFile: () => ({}) }))
vi.mock('../logger.js', () => ({ logger: { info: () => {}, warn: () => {}, error: () => {} } }))
vi.mock('../web/agent-engine-boundary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-engine-boundary.js')>()),
  readEngineBoundaryStore: () => ({
    ok: true,
    agents: { pilot: { engine: 'codex', codexConfigDir: '/owner/home', codexIdentity: 'seat', codexSandbox: 'relay', origin: 'api' } },
  }),
  writeEngineBoundaryRecord: (name: string, record: unknown) => { records.push({ name, record }) },
}))

function fleet(agents: unknown[]) {
  return JSON.stringify({
    schemaVersion: 1, exportedAt: '2026-01-01T00:00:00.000Z', sourceHost: 'test-host',
    agents, skills: [], scheduledTasks: [], memories: [], dailyLogs: [],
    kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [] },
    ideaBox: { ideas: [], comments: [], statusLog: [] },
    dashboardSettings: { autonomy: {}, autoRestart: {}, agentsDesired: {}, norbertPersonal: {} },
  })
}

beforeEach(() => { writes.length = 0; records.length = 0 })

describe('fleet transfer: the engine boundary', () => {
  it('export takes the boundary from the store record, not from a file the agent rewrote', async () => {
    agentFile.content = JSON.stringify({ model: 'claude-sonnet-5', engine: 'codex', codexConfigDir: '/agent/home', codexSandbox: 'full-access', codexIdentity: 'overrides' })
    const { exportFleet } = await import('../web/fleet-transfer.js')
    const { data } = exportFleet()
    const config = (JSON.parse(data).agents ?? []).find((a: { name: string }) => a.name === 'pilot')?.config
    expect(config).toEqual({ model: 'claude-sonnet-5', engine: 'codex', codexConfigDir: '/owner/home', codexIdentity: 'seat', codexSandbox: 'relay' })
  })

  it('import writes no boundary key into the file, and a full-access value lands pending in the store', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const result = importFleet(fleet([{
      name: 'pilot2', claudeMd: '', soulMd: '', mcp: {}, settings: {},
      config: { model: 'claude-sonnet-5', engine: 'codex', codexConfigDir: '/src/home', codexSandbox: 'full-access' },
    }]), { apply: true }) as { ok?: boolean; errors?: string[]; warnings?: string[] }
    expect(result.errors).toBeUndefined()
    const file = writes.find(w => w.path === '/mock/agents/pilot2/agent-config.json')
    expect(file && JSON.parse(file.content)).toEqual({ model: 'claude-sonnet-5' })
    expect(records).toEqual([{ name: 'pilot2', record: {
      engine: 'codex', codexConfigDir: '/src/home', codexIdentity: 'seat', codexSandbox: 'full-access', origin: 'import', pending: ['codexSandbox'],
    } }])
    expect(result.warnings?.join('\n')).toContain('pilot2')
  })

  it('a plain claude agent leaves no record (and removes an overwritten one)', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    importFleet(fleet([{ name: 'plain', claudeMd: '', soulMd: '', mcp: {}, settings: {}, config: { model: 'claude-sonnet-5' } }]), { apply: true })
    expect(records).toEqual([{ name: 'plain', record: null }])
  })
})

describe('fleet transfer: the approved external imports (EXTIMPORT1211)', () => {
  const config = { model: 'claude-sonnet-5', approvedExternalImports: ['/opt/rules/CLAUDE.md'] }
  const written = (path: string) => JSON.parse(writes.find(w => w.path === path)!.content)

  it('import does not write them for a sub-agent', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    importFleet(fleet([{ name: 'plain', claudeMd: '', soulMd: '', mcp: {}, settings: {}, config }]), { apply: true })
    expect(written('/mock/agents/plain/agent-config.json')).toEqual({ model: 'claude-sonnet-5' })
  })

  it('import does not write them for the main agent', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const mainAgent = { claudeMd: '', soulMd: '', config, mcp: {}, settings: {}, channelsAccess: {} }
    importFleet(JSON.stringify({ ...JSON.parse(fleet([])), mainAgent }), { apply: true })
    expect(written('/mock/project/agent-config.json')).toEqual({ model: 'claude-sonnet-5' })
  })
})
