// Like sender-role-gate-store: installation data, protected by db-write-gate.
// Never import codexBinary from agent-config.json, including on first use.
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'
import { resolveCodexLaunchOptions } from './agent-engine.js'

export const CODEX_LAUNCH_OVERRIDES_FILE = 'agent-codex-launch-overrides.json'
type LaunchOverride = { codexBinary?: string }
type LaunchStore = Record<string, LaunchOverride>

export function codexLaunchOverridesPath(storeDir = STORE_DIR): string {
  return join(storeDir, CODEX_LAUNCH_OVERRIDES_FILE)
}

export function readCodexLaunchOverrides(path = codexLaunchOverridesPath()): LaunchStore {
  let fd: number
  try {
    // Refuse links and special files; a FIFO must not block dashboard or launch.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(`Cannot read Codex launch overrides: ${path}`, { cause: err })
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error('expected a regular file')
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected an object')
    for (const entry of Object.values(value)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
          Object.keys(entry).some(key => key !== 'codexBinary') ||
          (Object.hasOwn(entry, 'codexBinary') && typeof entry.codexBinary !== 'string')) {
        throw new Error('expected agent objects containing only codexBinary')
      }
      resolveCodexLaunchOptions(entry, 'codex')
    }
    return value as LaunchStore
  } catch (err) {
    throw new Error(`Invalid Codex launch overrides: ${path}`, { cause: err })
  } finally {
    closeSync(fd)
  }
}

export function readAgentCodexLaunchOverride(name: string, path = codexLaunchOverridesPath()): LaunchOverride {
  const store = readCodexLaunchOverrides(path)
  return Object.hasOwn(store, name) ? store[name] : {}
}

/** Only owner routes call this writer, after their owner and stopped checks. */
export function writeAgentCodexLaunchOverride(name: string, binary: string | null, path = codexLaunchOverridesPath()): void {
  if (binary !== null && typeof binary !== 'string') throw new Error('codexBinary must be a string or null')
  const entry = resolveCodexLaunchOptions({ codexBinary: binary }, 'codex')
  // Validate every entry before changing anything. Malformed data is never overwritten.
  const store = readCodexLaunchOverrides(path)
  if (binary === null) delete store[name]
  else Object.defineProperty(store, name, { value: entry, enumerable: true, configurable: true, writable: true })
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(tmp, path)
  } finally {
    try { unlinkSync(tmp) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
  }
}
