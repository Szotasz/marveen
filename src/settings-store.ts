import { existsSync, mkdirSync, readFileSync, watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from './config.js'
import { readEnvFile } from './env.js'
import { atomicWriteFileSync } from './web/atomic-write.js'
import {
  SETTINGS_REGISTRY, envValueTightens, getSettingDefinition, isOverridesOnly, validateSettingValue, type SettingDefinition,
} from './config-registry.js'

// Writable override layer for registry-backed settings. Resolution order for
// any registered key is: config-overrides.json > .env > registry default.
// An OVERRIDES-ONLY key (isOverridesOnly: a security control) takes its .env
// line only when that line tightens the default (ENVRELAXGATE1104 step 2): the
// .env can be written without the dashboard's owner check. Its override still
// applies either way, a loosening one too: that is the owner's own decision.
// Writes are atomic (tmp file + rename, via atomicWriteFileSync) so a crash
// mid-write can never leave a half-written or zero-byte overrides file. A
// directory watch keeps the in-memory cache in sync if the file is edited
// outside this process (e.g. by hand over SSH); our own writes update the
// cache directly without waiting for the watch event.
export const OVERRIDES_PATH = join(STORE_DIR, 'config-overrides.json')

let cache: Record<string, string | number> = {}
let watcher: FSWatcher | undefined

// 'unreadable' = the file is on disk but cannot be read, does not parse as JSON,
// or parses to something that is not an object. Every getter then treats it
// as empty, so a key written in it does not take effect -- which a message must
// not report as "the file does not contain the key" (card 8a4056ad, a review
// finding). The cause is kept apart, because it is measured, not guessed: the
// fs error code of the read (EACCES, EISDIR, ...), 'invalid-json' or
// 'not-an-object' (found in review: a chmod 000 file was reported as bad JSON).
export type OverridesFileState = 'missing' | 'readable' | 'unreadable'
export type OverridesFileCheck = { state: OverridesFileState; cause?: string }

function readOverridesFile(): OverridesFileCheck & { values: Record<string, string | number> } {
  if (!existsSync(OVERRIDES_PATH)) return { state: 'missing', values: {} }
  let raw: string
  try {
    raw = readFileSync(OVERRIDES_PATH, 'utf-8')
  } catch (err) {
    return { state: 'unreadable', cause: (err as NodeJS.ErrnoException)?.code ?? 'read-error', values: {} }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { state: 'unreadable', cause: 'invalid-json', values: {} }
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return { state: 'readable', values: parsed as Record<string, string | number> }
  }
  return { state: 'unreadable', cause: 'not-an-object', values: {} }
}

function loadFromDisk(): Record<string, string | number> {
  return readOverridesFile().values
}

// The state of config-overrides.json on disk right now (and, when unreadable,
// the measured cause), by the same read the cache is loaded with, so
// "unreadable" here means exactly "read as empty".
export function getOverridesFileState(): OverridesFileCheck {
  const { state, cause } = readOverridesFile()
  return cause === undefined ? { state } : { state, cause }
}

cache = loadFromDisk()

// Lazily start the directory watch on first use rather than at import time,
// so importing this module in a test (no STORE_DIR yet) does not throw.
function ensureWatching(): void {
  if (watcher) return
  try {
    mkdirSync(STORE_DIR, { recursive: true })
    watcher = watch(STORE_DIR, { persistent: false }, (_event, filename) => {
      if (filename !== 'config-overrides.json') return
      cache = loadFromDisk()
      for (const listener of reloadListeners) {
        try { listener() } catch { /* a listener never breaks the reload */ }
      }
    })
  } catch {
    // Best-effort: if the platform/FS doesn't support watching the
    // directory, the cache simply stays as of the last read/write from this
    // process -- still correct for the common single-process case.
  }
}

// Called after the watch reloaded config-overrides.json from disk (an edit outside this process). The dashboard's
// overrides-health check listens here, so an overrides file that turns unreadable is reported when it happens.
const reloadListeners: Array<() => void> = []
export function onOverridesReload(listener: () => void): void {
  reloadListeners.push(listener)
  ensureWatching()
}

export function getOverrides(): Record<string, string | number> {
  ensureWatching()
  return { ...cache }
}

function coerce(def: SettingDefinition, raw: string | number): string | number {
  if (def.type === 'int') return typeof raw === 'number' ? raw : parseInt(raw, 10)
  return String(raw)
}

export type SettingSource = 'override' | 'env' | 'default'

// Resolves the effective value for a registered key AND says which layer
// answered: override > .env > registry default. Reads .env fresh (cheap,
// scoped to one key) rather than relying on the boot-time config.ts
// constants, so this resolution stays correct independent of when the
// process last restarted. The source is for messages that have to NAME the
// reason for a value instead of guessing it (card 8a4056ad: a guard said
// "config-overrides.json was deleted and there is no .env key" about an
// explicit 0 in .env).
export function getEffectiveSettingSource(key: string): { value: string | number; source: SettingSource } {
  ensureWatching()
  const def = getSettingDefinition(key)
  if (!def) throw new Error(`Unknown setting key: ${key}`)
  if (key in cache) return { value: coerce(def, cache[key]), source: 'override' }
  const envValue = envLayer(def, key).value
  if (envValue !== undefined) return { value: coerce(def, envValue), source: 'env' }
  return { value: def.default, source: 'default' }
}

// The .env layer for one key. An overrides-only key's line counts only when it tightens the default; a loosening
// line is IGNORED, and getIgnoredEnvKeys names it (the name only, never the value).
function envLayer(def: SettingDefinition, key: string): { value?: string; ignored: boolean } {
  const envValue = readEnvFile([key])[key]
  if (envValue === undefined) return { ignored: false }
  if (envLineIgnored(def, envValue)) return { ignored: true }
  return { value: envValue, ignored: false }
}

// Does the overrides-only rule leave this .env value out? Never for a key whose .env line a consumer still reads
// (envStillApplies): calling that line ignored would tell the owner the opposite of what is in effect.
function envLineIgnored(def: SettingDefinition, envValue: string): boolean {
  return isOverridesOnly(def) && def.envStillApplies !== true && !envValueTightens(def, envValue)
}

// Is this key's .env line ignored by the overrides-only rule? For the Settings page marker (envIgnored).
export function isEnvValueIgnored(key: string): boolean {
  const def = getSettingDefinition(key)
  if (!def) throw new Error(`Unknown setting key: ${key}`)
  return envLayer(def, key).ignored
}

// Every overrides-only key whose .env line the rule ignores, in registry order. NAMES only: the values may be
// secrets or routing targets, and this list goes to the boot log, the update output and the Settings page.
export function getIgnoredEnvKeys(): string[] {
  const keys = SETTINGS_REGISTRY.filter(isOverridesOnly).map((d) => d.key)
  const env = readEnvFile(keys)
  return keys.filter((key) => env[key] !== undefined && envLineIgnored(getSettingDefinition(key)!, env[key]))
}

// The overrides-only keys, in registry order: what an unreadable overrides file can drop to the default.
export function getOverridesOnlyKeys(): string[] {
  return SETTINGS_REGISTRY.filter(isOverridesOnly).map((d) => d.key)
}

// What would answer for this key WITHOUT its override: .env, then the registry
// default. This is what a reset turns the value into, and the page shows it
// before the reset happens (review of #1908: a confirmation that lists only key
// names cannot show that a reset switches a notification back on).
export function getSettingFallback(key: string): { value: string | number; source: Exclude<SettingSource, 'override'> } {
  const def = getSettingDefinition(key)
  if (!def) throw new Error(`Unknown setting key: ${key}`)
  const envValue = envLayer(def, key).value
  if (envValue !== undefined) return { value: coerce(def, envValue), source: 'env' }
  return { value: def.default, source: 'default' }
}

export function getEffectiveSettingValue(key: string): string | number {
  return getEffectiveSettingSource(key).value
}

export interface SetOverrideResult {
  ok: boolean
  error?: string
}

// Validates against the registry, then atomically persists the whole
// overrides file and updates the in-memory cache. Validation happens before
// any disk write, so an invalid value never reaches the file -- combined
// with the atomic write, a failure at any point leaves the previous state
// fully intact (no partial save).
export function setOverride(key: string, rawValue: unknown): SetOverrideResult {
  const def = getSettingDefinition(key)
  if (!def) return { ok: false, error: `Ismeretlen kulcs: ${key}` }

  const validation = validateSettingValue(def, rawValue)
  if (!validation.ok) return { ok: false, error: validation.error }

  ensureWatching()
  // SETOVERRIDEUNREAD1220: an unreadable file reads as {}, so writing over it would drop every
  // other override, a tightening one too. Refused, as clearOverride does.
  const file = readOverridesFile()
  if (file.state === 'unreadable') {
    return { ok: false, error: `A config-overrides.json nem olvasható (${file.cause ?? 'ismeretlen ok'}), ezért nem írom felül.` }
  }
  mkdirSync(STORE_DIR, { recursive: true })
  const next = { ...file.values, [key]: validation.value! }
  atomicWriteFileSync(OVERRIDES_PATH, JSON.stringify(next, null, 2))
  cache = next
  return { ok: true }
}

export interface ClearOverrideResult {
  ok: boolean
  /** false when there was no override to remove (the call is idempotent). */
  removed: boolean
  error?: string
}

// The inverse of setOverride: drops the key from config-overrides.json, so the
// value falls back to the next layer (.env, then the registry default). Before
// this existed an override could only be replaced, never removed -- so a value
// saved once kept shadowing the registry default for good, including a default
// a later release changed, and the only way back was editing the file by hand.
// Same atomic write as setOverride; an unreadable overrides file is refused
// rather than rewritten, because "read as empty" plus a write would silently
// drop every other key in it.
export function clearOverride(key: string): ClearOverrideResult {
  const def = getSettingDefinition(key)
  if (!def) return { ok: false, removed: false, error: `Ismeretlen kulcs: ${key}` }

  ensureWatching()
  const file = readOverridesFile()
  if (file.state === 'unreadable') {
    return { ok: false, removed: false, error: `A config-overrides.json nem olvasható (${file.cause ?? 'ismeretlen ok'}), ezért nem írom felül.` }
  }
  if (!(key in file.values)) {
    cache = file.values
    return { ok: true, removed: false }
  }
  const next = { ...file.values }
  delete next[key]
  mkdirSync(STORE_DIR, { recursive: true })
  atomicWriteFileSync(OVERRIDES_PATH, JSON.stringify(next, null, 2))
  cache = next
  return { ok: true, removed: true }
}

// Test-only escape hatch: forces the in-memory cache back to whatever is
// currently on disk (or empty if absent), bypassing the watch debounce.
export function reloadOverridesForTest(): void {
  cache = loadFromDisk()
}
