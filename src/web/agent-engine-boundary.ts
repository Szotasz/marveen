// CODEXCONFHATAR1212: the fields that decide a Codex agent's boundary at start (engine, codexSandbox, codexIdentity,
// codexConfigDir) come from ONE file under store/, which only the dashboard writes, and never from the agent's own
// agents/<name>/agent-config.json; a value there is no owner decision. Same pattern as the sender-role gates
// (sender-role-gate-store.ts): the store file is on the install-file gate's protected list
// (scripts/hooks/db-write-gate.mjs), and its one writer is the owner API (create, PUT), plus the import paths and the
// one-time move below.
//
// A record may carry `pending`: a value the owner has not confirmed yet (full-access, or an engine the old file
// gave). An agent with a pending field does not start; only an owner PUT that sets that field clears it.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'
import {
  codexLaunchFilePath, codexLaunchValues, codexRelayDir, resolveAgentEngine, resolveCodexConfigDir, resolveCodexIdentity,
  resolveCodexSandbox, workspaceCodexOverridesPath,
  type AgentEngine, type AgentEngineConfig, type CodexIdentity, type CodexSandboxProfile,
} from './agent-engine.js'

export const ENGINE_BOUNDARY_FILE = 'agent-engine-boundary.json'
/** The boundary keys. A launch-only field added later (e.g. a per-agent binary) joins this list, not agent-config.json. */
export const ENGINE_BOUNDARY_KEYS = ['engine', 'codexConfigDir', 'codexIdentity', 'codexSandbox', 'codexModel', 'codexEffort', 'codexBinary', 'codexWebSearch'] as const
export type PendingField = 'engine' | 'codexSandbox'
export type BoundaryOrigin = 'api' | 'migration' | 'import'

export interface BoundaryRecord {
  engine: AgentEngine
  codexConfigDir?: string
  codexIdentity?: CodexIdentity
  codexSandbox?: CodexSandboxProfile
  /** CODEXUI1213: launch-only owner values; absent = Codex's own default. */
  codexModel?: string
  codexEffort?: string
  /** Owner-only per-agent Codex executable; never exported or imported. */
  codexBinary?: string
  /** CODEXWEBSEARCH1224: the owner's web search switch, relay only; never exported or imported. */
  codexWebSearch?: true
  /** Values the owner still has to confirm; the agent does not start while this is non-empty. */
  pending?: PendingField[]
  origin: BoundaryOrigin
}

/** CODEXSEARCHTAINT1224: an agent whose web search was turned off (or that went away with it on). 'open' until its next
 *  start, then the id of the last message written before that start. It stands beside the records, so a later save or
 *  the agent's removal never drops it. */
export type SearchMark = 'open' | number

export type BoundaryStore = { ok: true; agents: Record<string, BoundaryRecord>; searchMarks?: Record<string, SearchMark> } | { ok: false }

export function engineBoundaryPath(storeDir: string = STORE_DIR): string {
  return join(storeDir, ENGINE_BOUNDARY_FILE)
}

export function readEngineBoundaryStore(path: string = engineBoundaryPath()): BoundaryStore {
  if (!existsSync(path)) return { ok: true, agents: {} }
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)))
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false }
    const agents = (value as { agents?: unknown }).agents
    if (!agents || typeof agents !== 'object' || Array.isArray(agents)) return { ok: false }
    const marks = (value as { searchMarks?: unknown }).searchMarks
    if (marks === undefined) return { ok: true, agents: agents as Record<string, BoundaryRecord> }
    // A malformed mark is an unreadable store: the stricter reading, and no write replaces it.
    if (!marks || typeof marks !== 'object' || Array.isArray(marks)) return { ok: false }
    if (!Object.values(marks).every(mark => mark === 'open' || (Number.isSafeInteger(mark) && mark >= 0))) return { ok: false }
    return { ok: true, agents: agents as Record<string, BoundaryRecord>, searchMarks: marks as Record<string, SearchMark> }
  } catch {
    return { ok: false }
  }
}

function writeStore(agents: Record<string, BoundaryRecord>, searchMarks: Record<string, SearchMark>, path: string): void {
  const body = JSON.stringify({ version: 1, agents, ...(Object.keys(searchMarks).length ? { searchMarks } : {}) }, null, 2) + '\n'
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, body, { mode: 0o600 })
  renameSync(tmp, path)
  if (readFileSync(path, 'utf-8') !== body) throw new Error(`engine boundary store did not read back after the write: ${path}`)
}

/** Set (or with null remove) one agent's record. An unreadable store refuses the write instead of replacing it. */
export function writeEngineBoundaryRecord(name: string, record: BoundaryRecord | null, path: string = engineBoundaryPath()): void {
  const store = readEngineBoundaryStore(path)
  if (!store.ok) throw new Error(`engine boundary store is unreadable, not overwriting it: ${path}`)
  // Removing a record that is not there writes nothing (and never creates the file, which marks the one-time move).
  if (record === null && !Object.hasOwn(store.agents, name)) return
  const agents = { ...store.agents }
  const searchMarks = { ...store.searchMarks }
  // CODEXSEARCHTAINT1224: every way out of web search passes here (switch, mode, engine, import, removal).
  if (Object.hasOwn(agents, name) && searchesWeb(agents[name]) && !searchesWeb(record)) searchMarks[name] = 'open'
  if (record === null) delete agents[name]
  else agents[name] = record
  writeStore(agents, searchMarks, path)
}

/** Close an agent's open mark with the last message id before its new session. Any other state stays as it is. */
export function closeSearchMark(name: string, lastMessageId: number, path: string = engineBoundaryPath()): void {
  const store = readEngineBoundaryStore(path)
  if (!store.ok) throw new Error(`engine boundary store is unreadable, not overwriting it: ${path}`)
  if (searchMarkOf(store, name) !== 'open') return
  writeStore(store.agents, { ...store.searchMarks, [name]: lastMessageId }, path)
}

function searchMarkOf(store: Extract<BoundaryStore, { ok: true }>, name: string): SearchMark | undefined {
  return store.searchMarks && Object.hasOwn(store.searchMarks, name) ? store.searchMarks[name] : undefined
}

/** Whether the next start of this agent has a mark to close: it is open, and the agent does not search again. */
export function searchMarkToClose(name: string, path: string = engineBoundaryPath()): boolean {
  const store = readEngineBoundaryStore(path)
  if (!store.ok) return false
  return searchMarkOf(store, name) === 'open' && !(Object.hasOwn(store.agents, name) && searchesWeb(store.agents[name]))
}

/** Whether this message of the agent was written while it could still carry search results, though the switch is off
 *  now. An unreadable store answers as codexWebSearchOn does. */
export function searchMarkCovers(name: string, messageId: number, path: string = engineBoundaryPath()): boolean {
  const store = readEngineBoundaryStore(path)
  if (!store.ok) return hasRelaySpool(name)
  const mark = searchMarkOf(store, name)
  return mark !== undefined && (mark === 'open' || messageId <= mark)
}

/** The boundary keys as validateAgentEngine takes them (absent keys stay absent, so the resolvers apply defaults). */
export function boundaryConfigInput(record: BoundaryRecord): Record<string, unknown> {
  const out: Record<string, unknown> = { engine: record.engine }
  if (record.codexConfigDir !== undefined) out.codexConfigDir = record.codexConfigDir
  if (record.codexIdentity !== undefined) out.codexIdentity = record.codexIdentity
  if (record.codexSandbox !== undefined) out.codexSandbox = record.codexSandbox
  if (record.codexModel !== undefined) out.codexModel = record.codexModel
  if (record.codexEffort !== undefined) out.codexEffort = record.codexEffort
  if (record.codexBinary !== undefined) out.codexBinary = record.codexBinary
  if (record.codexWebSearch !== undefined) out.codexWebSearch = record.codexWebSearch
  return out
}

/** agent-config.json without the boundary keys: what the file may still contribute (the channel-binding refusal). */
export function withoutBoundaryKeys(config: Record<string, unknown>): Record<string, unknown> {
  const out = { ...config }
  for (const key of ENGINE_BOUNDARY_KEYS) delete out[key]
  return out
}

/** A record from a resolved, owner-written engine config (create, PUT). */
export function recordFromEngineConfig(config: AgentEngineConfig, origin: BoundaryOrigin, pending: PendingField[] = []): BoundaryRecord {
  const record: BoundaryRecord = { engine: config.engine, origin }
  if (config.engine === 'codex') {
    if (config.codexConfigDir) record.codexConfigDir = config.codexConfigDir
    record.codexIdentity = config.codexIdentity
    record.codexSandbox = config.codexSandbox
    if (config.codexModel !== undefined) record.codexModel = config.codexModel
    if (config.codexEffort !== undefined) record.codexEffort = config.codexEffort
    if (config.codexBinary !== undefined) record.codexBinary = config.codexBinary
    if (config.codexWebSearch) record.codexWebSearch = true
  }
  // A waiting sandbox belongs to a Codex start only: on any other engine there is nothing left to confirm (Samu 96096).
  const waiting = config.engine === 'codex' ? pending : pending.filter(field => field !== 'codexSandbox')
  if (waiting.length) record.pending = waiting
  return record
}

/**
 * CODEXWEBSEARCH1224 (owner decision 12-24): whether this agent reads web search results. Its messages then reach the
 * other agents as untrusted text (agent-message-wrap.ts), because a result can steer it. When the store cannot be read,
 * an agent with a relay spool counts as searching.
 */
export function codexWebSearchOn(name: string, path: string = engineBoundaryPath()): boolean {
  const store = readEngineBoundaryStore(path)
  if (!store.ok) return hasRelaySpool(name)
  return Object.hasOwn(store.agents, name) && searchesWeb(store.agents[name])
}

function searchesWeb(record: BoundaryRecord | null): boolean {
  return record?.engine === 'codex' && record.codexWebSearch !== undefined
}

function hasRelaySpool(name: string): boolean {
  try {
    return existsSync(codexRelayDir(name))
  } catch {
    return false // an unusable name has no spool
  }
}

function hasCodexLaunchFile(name: string): boolean {
  try {
    return existsSync(codexLaunchFilePath(name))
  } catch {
    return false // an unusable name has no launch file
  }
}

/** Whether a Codex launch left its marks for this agent: its relay spool, or its overrides file (the one under store/,
 *  or the one an earlier version wrote into the agent's folder). */
export function hasCodexTrace(name: string, agentFolder: string): boolean {
  return hasRelaySpool(name) || hasCodexLaunchFile(name) || existsSync(workspaceCodexOverridesPath(agentFolder))
}

/**
 * The record an import writes for `name`: the package's own one, or for a plain Claude agent (null) one that waits for
 * the owner, when a Codex agent ran here under this name, or when the record it replaces is a Codex one or has any
 * field waiting (no trace need be left by then). To be asked before anything of the replaced agent is removed. An
 * unreadable store stops the import.
 */
export function importedRecord(name: string, agentFolder: string, record: BoundaryRecord | null, path: string = engineBoundaryPath()): BoundaryRecord | null {
  const store = readEngineBoundaryStore(path)
  if (!store.ok) throw new Error(`engine boundary store is unreadable, not overwriting it: ${path}`)
  if (record) return record
  const old = Object.hasOwn(store.agents, name) ? store.agents[name] : undefined
  const waits = old !== undefined && (old.engine !== 'claude' || !!old.pending?.length)
  return waits || hasCodexTrace(name, agentFolder) ? { engine: 'claude', pending: ['engine'], origin: 'import' } : null
}

/**
 * A record from a config file the owner did not write through the API: the old agent-config.json at the one-time
 * move, or an imported package. Nothing that loosens comes over silently:
 *  - codexSandbox full-access stays pending until the owner confirms it;
 *  - an engine the file gives but that does not validate, or a claude engine beside a Codex trace, is pending as
 *    well, and the agent does not start until the owner sets the engine.
 */
export function recordFromUnconfirmedConfig(config: Record<string, unknown>, opts: { codexTrace: boolean; origin: BoundaryOrigin }): BoundaryRecord {
  let engine: AgentEngine
  try {
    engine = resolveAgentEngine(config.engine)
  } catch {
    return { engine: 'claude', pending: ['engine'], origin: opts.origin }
  }
  if (engine === 'claude') {
    return opts.codexTrace ? { engine: 'claude', pending: ['engine'], origin: opts.origin } : { engine: 'claude', origin: opts.origin }
  }
  // The same per-field resolvers the reader used before this move (an imported agent keeps its engine visible while
  // its machine-specific home is still missing); the start's validateAgentEngine still refuses what cannot launch.
  let resolved: AgentEngineConfig
  try {
    resolved = {
      engine,
      codexConfigDir: resolveCodexConfigDir(config.codexConfigDir),
      codexIdentity: resolveCodexIdentity(config.codexIdentity, engine),
      codexSandbox: resolveCodexSandbox(config.codexSandbox, engine),
      ...codexLaunchValues(config, engine),
    }
  } catch {
    return { engine: 'claude', pending: ['engine'], origin: opts.origin }
  }
  const unconfirmed = recordFromEngineConfig(resolved, opts.origin, resolved.codexSandbox === 'full-access' ? ['codexSandbox'] : [])
  delete unconfirmed.codexBinary
  return unconfirmed
}

/**
 * One-time move of the boundary fields from every agent's own agent-config.json into the store (the dashboard's
 * start). It runs only while the store file does not exist and then writes it: the file's existence marks the move as
 * done, so a later change of the file never reaches the store. Returns the moved records, or
 * null when the store was already there.
 */
export function migrateEngineBoundary(names: readonly string[], readAgentConfig: (name: string) => unknown,
  codexTrace: (name: string) => boolean, path: string = engineBoundaryPath()): Record<string, BoundaryRecord> | null {
  if (existsSync(path)) return null
  const agents: Record<string, BoundaryRecord> = {}
  for (const name of names) {
    let cfg: Record<string, unknown> = {}
    try {
      const raw = readAgentConfig(name)
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) cfg = raw as Record<string, unknown>
    } catch { /* unreadable: the defaults, with the trace check below */ }
    const record = recordFromUnconfirmedConfig(cfg, { codexTrace: codexTrace(name), origin: 'migration' })
    if (record.engine === 'claude' && !record.pending) continue
    agents[name] = record
  }
  writeStore(agents, {}, path)
  return agents
}

/** The exported config carries this key when the record waits for the owner, so an export-import round keeps it. */
export const EXPORT_PENDING_KEY = 'engineBoundaryPending'

/** An agent's config for an export: the file's other fields, the boundary from the store record (C5). */
export function exportBoundaryConfig(fileConfig: Record<string, unknown>, record: BoundaryRecord | undefined): Record<string, unknown> {
  const out = withoutBoundaryKeys(fileConfig)
  delete out[EXPORT_PENDING_KEY]
  if (record) {
    Object.assign(out, boundaryConfigInput(record))
    delete out.codexBinary // an executable path never travels in a bundle
    delete out.codexWebSearch // the owner of the other install turns it on there
    if (record.pending?.length) out[EXPORT_PENDING_KEY] = [...record.pending]
  }
  return out
}

/**
 * An imported agent's config split in two: the file to write (no boundary keys), and the store record (null for a
 * plain claude agent). The package is no owner decision: full-access and an unvalidated engine stay pending, and a
 * pending mark the export carried stays.
 */
export function importBoundary(config: Record<string, unknown>): { fileConfig: Record<string, unknown>; record: BoundaryRecord | null } {
  const record = recordFromUnconfirmedConfig(config, { codexTrace: false, origin: 'import' })
  delete record.codexBinary
  const carried = Array.isArray(config[EXPORT_PENDING_KEY])
    ? (config[EXPORT_PENDING_KEY] as unknown[]).filter((f): f is PendingField => f === 'engine' || f === 'codexSandbox')
    : []
  const pending = [...new Set([...(record.pending ?? []), ...carried])]
  const fileConfig = withoutBoundaryKeys(config)
  delete fileConfig[EXPORT_PENDING_KEY]
  if (record.engine === 'claude' && !pending.length) return { fileConfig, record: null }
  return { fileConfig, record: { ...record, ...(pending.length ? { pending } : {}) } }
}

/** The start refusal for a pending record: what waits, and the one owner step that clears it. */
export function engineBoundaryPendingError(pending: readonly PendingField[]): string {
  return `The agent's ${pending.join(' and ')} ${pending.length > 1 ? 'wait' : 'waits'} for the owner's confirmation (engine boundary not set by the owner). ` +
    'It does not start until the owner sets that field through the dashboard login (PUT /api/agents/:name).'
}

/** The owner's review list: what waits for confirmation, and what the one-time move carried over from the old files. */
export function engineBoundaryReview(store: Extract<BoundaryStore, { ok: true }>): {
  pending: Array<{ name: string; fields: PendingField[]; engine: AgentEngine; codexSandbox?: CodexSandboxProfile }>
  carried: Array<{ name: string; engine: AgentEngine; codexIdentity?: CodexIdentity; codexConfigDir?: string; codexSandbox?: CodexSandboxProfile }>
} {
  const pending = []
  const carried = []
  for (const [name, r] of Object.entries(store.agents).sort(([a], [b]) => a.localeCompare(b))) {
    if (r.pending?.length) pending.push({ name, fields: [...r.pending], engine: r.engine, ...(r.codexSandbox ? { codexSandbox: r.codexSandbox } : {}) })
    if (r.origin === 'migration' && r.engine !== 'claude') {
      carried.push({ name, engine: r.engine, codexIdentity: r.codexIdentity, codexConfigDir: r.codexConfigDir, codexSandbox: r.codexSandbox })
    }
  }
  return { pending, carried }
}
