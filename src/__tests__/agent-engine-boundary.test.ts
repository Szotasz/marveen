// CODEXCONFHATAR1212: the engine boundary store (src/web/agent-engine-boundary.ts): the one-time move from the agents'
// own agent-config.json, the import and export of a bundle, and the reader's refusal of an unreadable store.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'engine-boundary-'))
vi.mock('../config.js', async original => ({
  ...await original<typeof import('../config.js')>(),
  get PROJECT_ROOT() { return sandbox },
  get STORE_DIR() { return join(sandbox, 'store') },
}))

const boundary = await import('../web/agent-engine-boundary.js')
const { agentDir, readAgentEngineConfig } = await import('../web/agent-config.js')
const { stageAgentForExport, importAgentBundle, exportAllAgentsBundle, importAllAgentsBundle, BUNDLE_SCHEMA_VERSION } = await import('../web/agent-bundle.js')
const storePath = () => boundary.engineBoundaryPath(join(sandbox, 'store'))
afterAll(() => rmSync(sandbox, { recursive: true, force: true }))
beforeEach(() => {
  rmSync(join(sandbox, 'store'), { recursive: true, force: true })
  rmSync(join(sandbox, 'agents'), { recursive: true, force: true })
  mkdirSync(join(sandbox, 'store'), { recursive: true })
})

function agent(name: string, config: unknown, extra: Record<string, string> = {}): void {
  const dir = agentDir(name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent-config.json'), typeof config === 'string' ? config : JSON.stringify(config))
  for (const [rel, content] of Object.entries(extra)) writeFileSync(join(dir, rel), content)
}
const readConfig = (name: string) => JSON.parse(readFileSync(join(agentDir(name), 'agent-config.json'), 'utf-8'))
const trace = (name: string) => boundary.hasCodexTrace(name, agentDir(name))

describe('the one-time move (C3)', () => {
  it('carries every value over, and nothing that loosens comes over without the owner', () => {
    agent('full', { engine: 'codex', codexConfigDir: '/h/full', codexSandbox: 'full-access' })
    agent('relay', { engine: 'codex', codexConfigDir: '/h/relay', codexIdentity: 'overrides' })
    agent('spool', { engine: 'claude' })
    mkdirSync(join(sandbox, 'store', 'codex-relay', 'spool'), { recursive: true })
    agent('overrides-file', {}, { '.codex-overrides': 'x' })
    agent('launch-file', {})
    mkdirSync(join(sandbox, 'store', 'codex-launch'), { recursive: true })
    writeFileSync(join(sandbox, 'store', 'codex-launch', 'launch-file.overrides'), 'x')
    agent('unknown', { engine: 'gpt' })
    agent('plain', { engine: 'claude', model: 'claude-sonnet-5' })
    agent('broken', '{not json')
    const names = ['full', 'relay', 'spool', 'overrides-file', 'launch-file', 'unknown', 'plain', 'broken']
    const moved = boundary.migrateEngineBoundary(names, readConfig, trace, storePath())
    expect(moved).toEqual({
      full: { engine: 'codex', codexConfigDir: '/h/full', codexIdentity: 'seat', codexSandbox: 'full-access', origin: 'migration', pending: ['codexSandbox'] },
      relay: { engine: 'codex', codexConfigDir: '/h/relay', codexIdentity: 'overrides', codexSandbox: 'relay', origin: 'migration' },
      spool: { engine: 'claude', origin: 'migration', pending: ['engine'] },
      'overrides-file': { engine: 'claude', origin: 'migration', pending: ['engine'] },
      'launch-file': { engine: 'claude', origin: 'migration', pending: ['engine'] },
      unknown: { engine: 'claude', origin: 'migration', pending: ['engine'] },
    })
    const store = boundary.readEngineBoundaryStore(storePath())
    expect(store).toEqual({ ok: true, agents: moved })
    expect(boundary.engineBoundaryReview(store as { ok: true; agents: Record<string, never> }).carried.map(r => r.name)).toEqual(['full', 'relay'])
    expect(readAgentEngineConfig('full').pending).toEqual(['codexSandbox'])
    expect(readAgentEngineConfig('relay')).toEqual({ engine: 'codex', codexConfigDir: '/h/relay', codexIdentity: 'overrides', codexSandbox: 'relay' })
    expect(readAgentEngineConfig('plain')).toEqual({ engine: 'claude', codexConfigDir: null, codexIdentity: 'seat', codexSandbox: 'full-access' })
  })

  it('runs once: an existing store file means done, and a later file value never reaches the store', () => {
    agent('a', { engine: 'codex', codexConfigDir: '/h/a' })
    expect(boundary.migrateEngineBoundary(['a'], readConfig, trace, storePath())).not.toBeNull()
    const before = readFileSync(storePath(), 'utf-8')
    agent('a', { engine: 'codex', codexConfigDir: '/h/a', codexSandbox: 'full-access' })
    expect(boundary.migrateEngineBoundary(['a'], readConfig, trace, storePath())).toBeNull()
    expect(readFileSync(storePath(), 'utf-8')).toBe(before)
    expect(readAgentEngineConfig('a').codexSandbox).toBe('relay')
  })

  it('the dashboard start runs the move with the Codex trace check and names the agents in its log line', () => {
    const src = readFileSync(resolve('src/index.ts'), 'utf-8')
    const at = src.indexOf('migrateEngineBoundary(listAgentNames()')
    expect(at).toBeGreaterThan(-1)
    const block = src.slice(at, at + 900)
    expect(block).toContain('(n) => hasCodexTrace(n, agentDir(n))')
    expect(block).toContain("logger.info({ agents: Object.keys(moved), pending }")
    expect(block).toContain("logger.warn({ pending }")
  })
})

describe('an unreadable store', () => {
  it('refuses the start read and refuses a write over it', () => {
    agent('x', { engine: 'claude' })
    writeFileSync(storePath(), '{not json')
    expect(() => readAgentEngineConfig('x')).toThrow('engine boundary store')
    expect(() => boundary.writeEngineBoundaryRecord('x', { engine: 'claude', origin: 'api' }, storePath())).toThrow('unreadable')
    expect(readFileSync(storePath(), 'utf-8')).toBe('{not json')
  })

  it('removing a record that is not there writes nothing', () => {
    boundary.writeEngineBoundaryRecord('nobody', null, storePath())
    expect(existsSync(storePath())).toBe(false)
  })
})

describe('agent bundle (C5)', () => {
  function pack(stageRoot: string, agentName: string): Buffer {
    writeFileSync(join(stageRoot, 'manifest.json'), JSON.stringify({ schemaVersion: BUNDLE_SCHEMA_VERSION, agentName, includesSecrets: false }))
    const out = join(stageRoot, '..', `${agentName}.tar.gz`)
    execFileSync('tar', ['-czf', out, '-C', stageRoot, 'manifest.json', 'agent'])
    return readFileSync(out)
  }

  it('export carries the store record over the file, and the pending mark', () => {
    agent('exp', { model: 'claude-sonnet-5', engine: 'codex', codexConfigDir: '/agent/home', codexSandbox: 'full-access' })
    boundary.writeEngineBoundaryRecord('exp', { engine: 'codex', codexConfigDir: '/owner/home', codexIdentity: 'seat', codexSandbox: 'relay', origin: 'migration', pending: ['engine'] }, storePath())
    const stage = mkdtempSync(join(sandbox, 'stage-'))
    stageAgentForExport('exp', join(stage, 'agent'), false)
    expect(JSON.parse(readFileSync(join(stage, 'agent', 'agent-config.json'), 'utf-8'))).toEqual({
      model: 'claude-sonnet-5', engine: 'codex', codexConfigDir: '/owner/home', codexIdentity: 'seat', codexSandbox: 'relay', engineBoundaryPending: ['engine'],
    })
    // The agent's own folder is untouched by the export.
    expect(readConfig('exp').codexSandbox).toBe('full-access')
  })

  it('import moves the boundary into the store, full-access pending, and keeps a carried pending mark', () => {
    const stage = mkdtempSync(join(sandbox, 'stage-'))
    mkdirSync(join(stage, 'agent'))
    writeFileSync(join(stage, 'agent', 'agent-config.json'), JSON.stringify({ model: 'claude-sonnet-5', engine: 'codex', codexConfigDir: '/src/home', codexSandbox: 'full-access' }))
    const dest = mkdtempSync(join(sandbox, 'dest-'))
    const result = importAgentBundle(pack(stage, 'imp'), { resolveDest: n => join(dest, n), boundaryPath: storePath() })
    expect(result.boundaryPending).toEqual(['codexSandbox'])
    const written = JSON.parse(readFileSync(join(dest, 'imp', 'agent-config.json'), 'utf-8'))
    for (const key of [...boundary.ENGINE_BOUNDARY_KEYS, 'engineBoundaryPending']) expect(written).not.toHaveProperty(key)
    const store = boundary.readEngineBoundaryStore(storePath())
    expect(store.ok && store.agents.imp).toMatchObject({ engine: 'codex', codexSandbox: 'full-access', origin: 'import', pending: ['codexSandbox'] })

    const relayStage = mkdtempSync(join(sandbox, 'stage-'))
    mkdirSync(join(relayStage, 'agent'))
    writeFileSync(join(relayStage, 'agent', 'agent-config.json'), JSON.stringify({ engine: 'codex', codexSandbox: 'relay', engineBoundaryPending: ['engine'] }))
    expect(importAgentBundle(pack(relayStage, 'carried'), { resolveDest: n => join(dest, n), boundaryPath: storePath() }).boundaryPending).toEqual(['engine'])
  })

  // IMPORTLAUNCHFILE1224: both imports, each with a package of the agent 'over' (a plain Claude one, or a Codex one that
  // waits for nothing), made before any Codex trace.
  const CODEX = { engine: 'codex', codexConfigDir: '/src/home', codexIdentity: 'seat', codexSandbox: 'relay' } as const
  const packed = {
    single: (codex = false) => {
      const stage = mkdtempSync(join(sandbox, 'stage-'))
      mkdirSync(join(stage, 'agent'))
      writeFileSync(join(stage, 'agent', 'agent-config.json'), JSON.stringify(codex ? CODEX : { engine: 'claude' }))
      const bytes = pack(stage, 'over')
      return () => importAgentBundle(bytes, { overwrite: true, boundaryPath: storePath() }).boundaryPending
    },
    all: (codex = false) => {
      const out = join(mkdtempSync(join(sandbox, 'stage-')), 'all.tar.gz')
      if (codex) boundary.writeEngineBoundaryRecord('over', { ...CODEX, origin: 'api' }, storePath())
      exportAllAgentsBundle(out, ['over'])
      if (codex) boundary.writeEngineBoundaryRecord('over', null, storePath())
      const bytes = readFileSync(out)
      return () => {
        const { imported } = importAllAgentsBundle(bytes, { overwrite: true, boundaryPath: storePath() })
        expect(imported.map(a => a.name)).toEqual(['over'])
        return imported[0].boundaryPending
      }
    },
  }
  const WAITS = { engine: 'claude', pending: ['engine'], origin: 'import' }
  const recordOfOver = () => {
    const store = boundary.readEngineBoundaryStore(storePath())
    if (!store.ok) throw new Error('the boundary store is unreadable')
    return store.agents.over
  }

  describe.each(['single', 'all'] as const)('a plain Claude agent over an existing one (%s)', way => {
    const launchFile = join(sandbox, 'store', 'codex-launch', 'over.overrides')
    const launched = () => {
      mkdirSync(join(sandbox, 'store', 'codex-launch'), { recursive: true })
      writeFileSync(launchFile, 'x')
    }
    let run: () => string[] | undefined
    beforeEach(() => {
      agent('over', { engine: 'claude' }, { 'old.txt': 'old' })
      run = packed[way]()
    })

    it('over a Codex agent it waits for the owner, and the launch file goes; a second import does not lift the wait', () => {
      launched()
      boundary.writeEngineBoundaryRecord('over', { engine: 'codex', codexIdentity: 'overrides', codexSandbox: 'relay', origin: 'api' }, storePath())
      for (const round of [1, 2]) {
        expect(run(), `import ${round}`).toEqual(['engine'])
        expect(existsSync(launchFile)).toBe(false)
        expect(recordOfOver()).toEqual(WAITS)
        expect(readAgentEngineConfig('over')).toMatchObject({ engine: 'claude', pending: ['engine'] })
      }
    })

    it('a Codex package in between does not lift the wait either', () => {
      const codex = packed[way](true)
      launched()
      boundary.writeEngineBoundaryRecord('over', { engine: 'codex', codexIdentity: 'overrides', codexSandbox: 'full-access', origin: 'api' }, storePath())
      expect(codex()).toBeUndefined()
      // No codexConfigDir: a bundle import leaves out what belongs to the source machine.
      expect(recordOfOver()).toEqual({ engine: 'codex', codexIdentity: 'seat', codexSandbox: 'relay', origin: 'import' })
      expect(trace('over')).toBe(false)
      expect(run()).toEqual(['engine'])
      expect(recordOfOver()).toEqual(WAITS)
      expect(readAgentEngineConfig('over')).toMatchObject({ engine: 'claude', pending: ['engine'] })
    })

    it('over a Codex record it waits with no trace left', () => {
      boundary.writeEngineBoundaryRecord('over', { engine: 'codex', codexIdentity: 'seat', codexSandbox: 'full-access', origin: 'api' }, storePath())
      expect(trace('over')).toBe(false)
      expect(run()).toEqual(['engine'])
      expect(recordOfOver()).toEqual(WAITS)
    })

    it('over a Claude record with only the sandbox waiting it waits too', () => {
      boundary.writeEngineBoundaryRecord('over', { engine: 'claude', pending: ['codexSandbox'], origin: 'import' }, storePath())
      expect(trace('over')).toBe(false)
      expect(run()).toEqual(['engine'])
      expect(recordOfOver()).toEqual(WAITS)
    })

    it('the trace is looked for before the old folder goes: an overrides file only in it is enough', () => {
      writeFileSync(join(agentDir('over'), '.codex-overrides'), 'x')
      expect(run()).toEqual(['engine'])
      expect(existsSync(join(agentDir('over'), '.codex-overrides'))).toBe(false)
      expect(recordOfOver()).toEqual(WAITS)
    })

    it('over a Claude agent it waits for nobody', () => {
      expect(run()).toBeUndefined()
      expect(recordOfOver()).toBeUndefined()
      expect(readAgentEngineConfig('over').pending).toBeUndefined()
      boundary.writeEngineBoundaryRecord('over', { engine: 'claude', origin: 'api' }, storePath())
      expect(run()).toBeUndefined()
      expect(recordOfOver()).toBeUndefined()
    })

    it('an unreadable store stops it before the first write', () => {
      launched()
      writeFileSync(join(agentDir('over'), 'old.txt'), 'kept')
      writeFileSync(storePath(), '{ not json')
      expect(run).toThrow('engine boundary store is unreadable')
      expect(readFileSync(join(agentDir('over'), 'old.txt'), 'utf-8')).toBe('kept')
      expect(existsSync(launchFile)).toBe(true)
      expect(readFileSync(storePath(), 'utf-8')).toBe('{ not json')
    })

    it('a record that cannot be written leaves the launch file, so the agent still waits', () => {
      launched()
      mkdirSync(`${storePath()}.tmp-${process.pid}`) // the store's temporary file cannot be made
      expect(run).toThrow()
      expect(existsSync(launchFile)).toBe(true)
      expect(readAgentEngineConfig('over').pending).toEqual(['engine'])
    })
  })
})

// CODEXWEBSEARCH1224: the web search switch stays on the install whose owner turned it on.
describe('codexWebSearch (never travels)', () => {
  const config = { engine: 'codex', codexConfigDir: '/tmp/codex-home-x', codexSandbox: 'relay', codexIdentity: 'seat', codexWebSearch: true } as const

  it('is a boundary key the record carries; off is not written', () => {
    expect(boundary.ENGINE_BOUNDARY_KEYS).toContain('codexWebSearch')
    const record = boundary.recordFromEngineConfig(config as never, 'api')
    expect(record.codexWebSearch).toBe(true)
    expect(boundary.boundaryConfigInput(record).codexWebSearch).toBe(true)
    expect(boundary.recordFromEngineConfig({ ...config, codexWebSearch: undefined } as never, 'api')).not.toHaveProperty('codexWebSearch')
  })

  it('an export, an import and a value from the agent-writable file all leave it off', () => {
    expect(boundary.exportBoundaryConfig({}, { ...config, origin: 'api' })).not.toHaveProperty('codexWebSearch')
    const { fileConfig, record } = boundary.importBoundary(config)
    expect(record).not.toHaveProperty('codexWebSearch')
    expect(fileConfig).not.toHaveProperty('codexWebSearch')
    expect(boundary.recordFromUnconfirmedConfig(config, { codexTrace: false, origin: 'migration' })).not.toHaveProperty('codexWebSearch')
  })
})

describe('codexBinary (an executable path never travels)', () => {
  const bin = '/opt/canary/bin/codex'
  const codexConfig = { engine: 'codex', codexConfigDir: '/tmp/codex-home-x', codexSandbox: 'relay', codexIdentity: 'seat', codexBinary: bin }
  const record = { engine: 'codex', codexConfigDir: '/tmp/codex-home-x', codexSandbox: 'relay', codexIdentity: 'seat', codexBinary: bin, origin: 'api' } as const

  it('is a boundary key; boundaryConfigInput and recordFromEngineConfig carry it', () => {
    expect(boundary.ENGINE_BOUNDARY_KEYS).toContain('codexBinary')
    expect(boundary.boundaryConfigInput(record).codexBinary).toBe(bin)
    expect(boundary.recordFromEngineConfig(codexConfig as never, 'api').codexBinary).toBe(bin)
  })

  it('exportBoundaryConfig omits it', () => {
    const out = boundary.exportBoundaryConfig({}, record)
    expect(out).not.toHaveProperty('codexBinary')
    expect(out.engine).toBe('codex')
  })

  it('importBoundary drops it: no record value, no pending, not in the file config', () => {
    const { fileConfig, record: imported } = boundary.importBoundary(codexConfig)
    expect(imported).not.toBeNull()
    expect(imported).not.toHaveProperty('codexBinary')
    expect(JSON.stringify(imported?.pending ?? [])).not.toContain('codexBinary')
    expect(fileConfig).not.toHaveProperty('codexBinary')
  })

  it('recordFromUnconfirmedConfig drops it', () => {
    const r = boundary.recordFromUnconfirmedConfig(codexConfig, { codexTrace: false, origin: 'migration' })
    expect(r.engine).toBe('codex')
    expect(r).not.toHaveProperty('codexBinary')
  })
})
