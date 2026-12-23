// Measures the INSTALLED Claude Code CLI version for the model picker gate
// (PICKERCLIKAPU923). Best effort and cached: a probe failure is a
// measurement result (`version: null`), never an exception, because the
// consumer fails OPEN on an unmeasured version.
import { execFile, execFileSync } from 'node:child_process'
import { tryResolveFromPath } from '../platform.js'
import { parseClaudeVersion } from '../claude-cli-support.js'
import { buildRemoteClaudeProbe } from './ssh-tmux.js'

export interface ClaudeCliVersionResult {
  /** Parsed dotted version, or null when not measurable. */
  version: string | null
  /** Epoch ms of the measurement. */
  measuredAt: number
  /** Why `version` is null; null when measured. */
  error: string | null
  /** 'probe' for a real `claude --version`, 'env' for the MARVEEN_CLAUDE_CLI_VERSION override. */
  source: 'probe' | 'env'
}

/** Operator/test override: when set, no binary is probed. Empty string means "unmeasured". */
export const CLI_VERSION_OVERRIDE_ENV = 'MARVEEN_CLAUDE_CLI_VERSION'
const CACHE_TTL_MS = 10 * 60 * 1000
const PROBE_TIMEOUT_MS = 10_000

let cache: ClaudeCliVersionResult | null = null

function fromEnv(): ClaudeCliVersionResult | null {
  const raw = process.env[CLI_VERSION_OVERRIDE_ENV]
  if (raw === undefined) return null
  const version = parseClaudeVersion(raw)
  return { version, measuredAt: Date.now(), error: version ? null : `override ${CLI_VERSION_OVERRIDE_ENV} carries no version`, source: 'env' }
}

/** The async probe running now, if any: callers during it share it instead of starting a child each. */
let pending: Promise<ClaudeCliVersionResult> | null = null

/**
 * Measures (or returns the cached) installed CLI version; one probe at a time. `fresh` bypasses the cache and a
 * probe already running (it may have started before a CLI update); the overtaken probe then leaves the cache alone.
 */
export function measureClaudeCliVersion(opts: { fresh?: boolean } = {}): Promise<ClaudeCliVersionResult> {
  const env = fromEnv()
  if (env) return Promise.resolve(env)
  if (!opts.fresh && cache && Date.now() - cache.measuredAt < CACHE_TTL_MS) return Promise.resolve(cache)
  if (!opts.fresh && pending) return pending
  const run: Promise<ClaudeCliVersionResult> = probeClaudeCliVersion()
    .then((result) => {
      if (pending === run) cache = result
      return result
    })
    .finally(() => { if (pending === run) pending = null })
  pending = run
  return run
}

function probeClaudeCliVersion(): Promise<ClaudeCliVersionResult> {
  return new Promise((resolve) => {
    const bin = tryResolveFromPath('claude')
    if (!bin) {
      resolve({ version: null, measuredAt: Date.now(), error: 'claude binary not found on PATH', source: 'probe' })
      return
    }
    execFile(bin, ['--version'], { encoding: 'utf-8', timeout: PROBE_TIMEOUT_MS }, (err, stdout) => {
      const version = parseClaudeVersion(String(stdout ?? ''))
      const error = err ? `claude --version failed: ${err.message.slice(0, 120)}` : version ? null : `unparseable output: ${String(stdout).slice(0, 60)}`
      resolve({ version: err ? null : version, measuredAt: Date.now(), error: err ? error : (version ? null : error), source: 'probe' })
    })
  })
}

/**
 * Synchronous twin of measureClaudeCliVersion, for the SYNC resolvers on a
 * launch path (DEFAULTCLIGUARD927: channel-monitor's readConfiguredMainModel
 * and the worker session start). Same override, same cache, same result shape;
 * a probe failure is `version: null`, never an exception. It blocks for the
 * length of one `claude --version` at most once per cache TTL.
 */
export function measureClaudeCliVersionSync(): ClaudeCliVersionResult {
  const env = fromEnv()
  if (env) return env
  if (cache && Date.now() - cache.measuredAt < CACHE_TTL_MS) return cache
  const bin = tryResolveFromPath('claude')
  if (!bin) {
    cache = { version: null, measuredAt: Date.now(), error: 'claude binary not found on PATH', source: 'probe' }
    return cache
  }
  try {
    const stdout = execFileSync(bin, ['--version'], { encoding: 'utf-8', timeout: PROBE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] })
    const version = parseClaudeVersion(stdout)
    cache = { version, measuredAt: Date.now(), error: version ? null : `unparseable output: ${String(stdout).slice(0, 60)}`, source: 'probe' }
  } catch (err) {
    cache = { version: null, measuredAt: Date.now(), error: `claude --version failed: ${(err as Error).message.slice(0, 120)}`, source: 'probe' }
  }
  return cache
}

/**
 * The Claude Code version on a remote agent's host (LATESTMODELREMOTE1223), or null when it cannot be measured. Not
 * cached: it is asked once per remote start. Only Claude Code's own line counts, a login banner may carry a dotted
 * number too.
 */
export function remoteClaudeCliVersion(
  host: string,
  run: (file: string, args: string[]) => string = (file, args) =>
    execFileSync(file, args, { encoding: 'utf-8', timeout: PROBE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }),
): string | null {
  try {
    const { file, args } = buildRemoteClaudeProbe(host, 'claude --version')
    return parseClaudeVersion(/^\d+\.\d+\.\d+ \(Claude Code\)/m.exec(run(file, args))?.[0])
  } catch {
    return null
  }
}

/**
 * The last measured version WITHOUT probing, for a request path that must not block (MODELUPGRADEHINT1216: the
 * agent list). The override wins; with no measurement it is null, which the consumer reads as fail-open. A
 * missing or expired measurement starts the async probe (one at a time), so the next read has it; a stale one is returned meanwhile.
 */
export function cachedClaudeCliVersion(): string | null {
  const env = fromEnv()
  if (env) return env.version
  if (!cache || Date.now() - cache.measuredAt >= CACHE_TTL_MS) void measureClaudeCliVersion()
  return cache?.version ?? null
}

/** Test hook: forget the cached measurement and any running probe. */
export function resetClaudeCliVersionCache(): void {
  cache = null
  pending = null
}
