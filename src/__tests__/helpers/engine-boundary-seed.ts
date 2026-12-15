// CODEXCONFHATAR1212: the start reads an agent's engine boundary from store/agent-engine-boundary.json, which the owner
// API writes. A test that sets up a Codex agent writes its agent-config.json AND the store record, as create/PUT would.
// The record carries the values as given (not resolved), so a test of an invalid stored value still reaches the resolver.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ENGINE_BOUNDARY_KEYS, engineBoundaryPath, writeEngineBoundaryRecord, type BoundaryRecord } from '../../web/agent-engine-boundary.js'

export function seedEngineBoundary(storeDir: string, name: string, config: Record<string, unknown>, extra: Partial<BoundaryRecord> = {}): void {
  const record: Record<string, unknown> = { engine: 'claude', origin: 'api' }
  for (const key of ENGINE_BOUNDARY_KEYS) {
    if (config[key] !== undefined && config[key] !== null) record[key] = config[key]
  }
  mkdirSync(storeDir, { recursive: true })
  writeEngineBoundaryRecord(name, { ...record, ...extra } as BoundaryRecord, engineBoundaryPath(storeDir))
}

/** The agent's agent-config.json as given, plus the store record the owner API would have written for it. */
export function seedAgentConfig(agentFolder: string, name: string, storeDir: string, config: Record<string, unknown>): void {
  mkdirSync(agentFolder, { recursive: true })
  writeFileSync(join(agentFolder, 'agent-config.json'), JSON.stringify(config))
  seedEngineBoundary(storeDir, name, config)
}
