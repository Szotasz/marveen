// CODEXINSTALL1214 (owner decision 2026-12-14 18:30): the Codex CLI, installed and updated from the dashboard.
//
// The install goes into the install root's own `.codex-cli/` folder, without root rights, on macOS and Linux alike:
// `npm ci --ignore-scripts` from the package.json and package-lock.json in scripts/codex-cli/. The lockfile pins the
// version AND the integrity (sha512) of the package and of every platform package, and npm ci checks them; the request
// carries nothing (no version, package name or path). One install runs at a time. The page gets an error class, never
// npm's output (a registry line may hold a credential from the owner's .npmrc).
//
// Measured 2026-12-14 (card CODEXINSTALL1214, 43053): npm ci of the pinned lock runs on macOS and on Linux as a
// non-root user; under the relay profile (macOS seatbelt) the codex under `.codex-cli/` starts, the same under store/
// does not, and the relay box cannot write `.codex-cli/`. NOT measured: the Linux bwrap relay box.
//
// Which codex a launch uses (codexBinForLaunch): MARVEEN_CODEX_BIN when the owner set it, else the own install when it
// is there, else `codex` on PATH. The own install comes before PATH, or an update could not win over an older global one.

import { spawn, execFile } from 'node:child_process'
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'
import { logger } from '../logger.js'

export const CODEX_CLI_PACKAGE = '@openai/codex'

export interface CodexCliPaths {
  /** scripts/codex-cli: package.json and package-lock.json, the pin. */
  pinDir: string
  /** <install root>/.codex-cli: the own install. */
  installDir: string
}

export const defaultCodexCliPaths = (): CodexCliPaths => ({
  pinDir: join(PROJECT_ROOT, 'scripts', 'codex-cli'),
  installDir: join(PROJECT_ROOT, '.codex-cli'),
})

export function ownCodexBin(paths: CodexCliPaths = defaultCodexCliPaths()): string {
  return join(paths.installDir, 'node_modules', '.bin', 'codex')
}

/** The version the pin installs, read from scripts/codex-cli/package.json (an exact x.y.z). */
export function pinnedCodexVersion(paths: CodexCliPaths = defaultCodexCliPaths()): string {
  const pkg = JSON.parse(readFileSync(join(paths.pinDir, 'package.json'), 'utf-8')) as { dependencies?: Record<string, string> }
  const v = pkg.dependencies?.[CODEX_CLI_PACKAGE] ?? ''
  if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Error(`scripts/codex-cli/package.json must pin ${CODEX_CLI_PACKAGE} to an exact version`)
  return v
}

function isExecutable(file: string): boolean {
  try { accessSync(file, constants.X_OK); return true } catch { return false }
}

function onPath(name: string, envPath: string | undefined): string | null {
  for (const dir of String(envPath ?? '').split(delimiter)) {
    if (!dir) continue
    const file = join(dir, name)
    if (isExecutable(file)) return file
  }
  return null
}

export type CodexBinSource = 'env' | 'own' | 'path'

/** Where the codex a launch would use is, and why; null when there is none. */
export function resolveCodexBin(env: NodeJS.ProcessEnv = process.env, paths: CodexCliPaths = defaultCodexCliPaths()): { bin: string; source: CodexBinSource } | null {
  const set = env.MARVEEN_CODEX_BIN
  if (set) {
    const bin = set.includes('/') ? (isExecutable(set) ? set : null) : onPath(set, env.PATH)
    return bin ? { bin, source: 'env' } : null
  }
  const own = ownCodexBin(paths)
  if (isExecutable(own)) return { bin: own, source: 'own' }
  const found = onPath('codex', env.PATH)
  return found ? { bin: found, source: 'path' } : null
}

/** The value a Codex launch and login get as their binary: the owner's MARVEEN_CODEX_BIN, the own install, or `codex`. */
export function codexBinForLaunch(env: NodeJS.ProcessEnv = process.env, paths: CodexCliPaths = defaultCodexCliPaths()): string {
  if (env.MARVEEN_CODEX_BIN) return env.MARVEEN_CODEX_BIN
  const own = ownCodexBin(paths)
  return isExecutable(own) ? own : 'codex'
}

/** x.y.z out of `codex --version` ("codex-cli 0.177.4"), or null. */
export function parseCodexVersion(out: string): string | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(out))
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null
}

/** -1, 0 or 1, comparing two x.y.z versions numerically. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1
  }
  return 0
}

export type CodexInstallError = 'env_override' | 'npm_missing' | 'npm_failed' | 'timeout' | 'version_mismatch' | 'swap_failed' | 'pin_missing'

export interface CodexCliStatus {
  /** A codex the launch would use was found and answered --version. */
  found: boolean
  source: CodexBinSource | null
  path: string | null
  version: string | null
  pinned: string
  /** found, and its version is at least the pinned one */
  current: boolean
  /** The dashboard installs or updates (no MARVEEN_CODEX_BIN set by the owner). */
  canInstall: boolean
  installing: boolean
  lastError: CodexInstallError | null
}

export interface CodexCliDeps {
  env: NodeJS.ProcessEnv
  paths: CodexCliPaths
  /** Runs `<bin> --version`; resolves its stdout, rejects on failure. */
  version: (bin: string) => Promise<string>
  /** Runs `npm ci ...` in cwd; resolves the exit code (or 'timeout' / 'missing'). */
  npmCi: (cwd: string) => Promise<number | 'timeout' | 'missing'>
}

const VERSION_TIMEOUT_MS = 10_000
const NPM_TIMEOUT_MS = 5 * 60_000

// Only what npm needs to reach the registry; no install secret rides along.
function npmEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue
    if (['PATH', 'HOME', 'TMPDIR', 'LANG', 'USER', 'LOGNAME', 'SHELL'].includes(k) || /^(?:https?|no)_proxy$/i.test(k) || /^npm_config_/i.test(k)) out[k] = v
  }
  return out
}

export const defaultCodexCliDeps = (): CodexCliDeps => ({
  env: process.env,
  paths: defaultCodexCliPaths(),
  version: (bin) => new Promise((resolve, reject) => {
    execFile(bin, ['--version'], { timeout: VERSION_TIMEOUT_MS, env: npmEnv(process.env) }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))))
  }),
  npmCi: (cwd) => new Promise((resolve) => {
    const npm = onPath('npm', process.env.PATH)
    if (!npm) { resolve('missing'); return }
    const child = spawn(npm, ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd, env: npmEnv(process.env), stdio: ['ignore', 'ignore', 'ignore'] })
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve('timeout') }, NPM_TIMEOUT_MS)
    child.on('error', () => { clearTimeout(timer); resolve('missing') })
    child.on('exit', (code) => { clearTimeout(timer); resolve(code ?? 1) })
  }),
})

let inflight: Promise<CodexCliStatus> | null = null
let lastError: CodexInstallError | null = null

export async function codexCliStatus(deps: CodexCliDeps = defaultCodexCliDeps()): Promise<CodexCliStatus> {
  const pinned = pinnedCodexVersion(deps.paths)
  const at = resolveCodexBin(deps.env, deps.paths)
  let version: string | null = null
  if (at) {
    try { version = parseCodexVersion(await deps.version(at.bin)) } catch { version = null }
  }
  const found = at !== null && version !== null
  return {
    found,
    source: at?.source ?? null,
    path: at?.bin ?? null,
    version,
    pinned,
    current: found && compareVersions(version!, pinned) >= 0,
    canInstall: !deps.env.MARVEEN_CODEX_BIN,
    installing: inflight !== null,
    lastError,
  }
}

/** Installs (or updates to) the pinned Codex CLI into `.codex-cli/`. A second call while one runs joins it. */
export function installCodexCli(deps: CodexCliDeps = defaultCodexCliDeps()): Promise<CodexCliStatus> {
  if (inflight) return inflight
  inflight = (async () => {
    lastError = await runInstall(deps)
    if (lastError) logger.warn({ error: lastError }, 'codex cli install failed')
    else logger.info({ version: pinnedCodexVersion(deps.paths) }, 'codex cli installed')
  })().finally(() => { inflight = null }).then(() => codexCliStatus(deps))
  return inflight
}

async function runInstall(deps: CodexCliDeps): Promise<CodexInstallError | null> {
  if (deps.env.MARVEEN_CODEX_BIN) return 'env_override'
  const { pinDir, installDir } = deps.paths
  let pinned: string
  try { pinned = pinnedCodexVersion(deps.paths) } catch { return 'pin_missing' }
  if (!existsSync(join(pinDir, 'package-lock.json'))) return 'pin_missing'
  // A fresh folder next to the install: npm ci fills it, and only a working codex of the pinned version replaces the
  // installed one.
  const staging = `${installDir}.staging-${process.pid}-${Date.now()}`
  try {
    mkdirSync(staging, { recursive: true })
    copyFileSync(join(pinDir, 'package.json'), join(staging, 'package.json'))
    copyFileSync(join(pinDir, 'package-lock.json'), join(staging, 'package-lock.json'))
    const rc = await deps.npmCi(staging)
    if (rc === 'missing') return 'npm_missing'
    if (rc === 'timeout') return 'timeout'
    if (rc !== 0) return 'npm_failed'
    let got: string | null = null
    try { got = parseCodexVersion(await deps.version(ownCodexBin({ pinDir, installDir: staging }))) } catch { got = null }
    if (got !== pinned) return 'version_mismatch'
    const old = `${installDir}.old-${process.pid}-${Date.now()}`
    try {
      if (existsSync(installDir)) renameSync(installDir, old)
      renameSync(staging, installDir)
    } catch (err) {
      logger.warn({ err }, 'codex cli install: the swap failed')
      if (!existsSync(installDir) && existsSync(old)) { try { renameSync(old, installDir) } catch { /* reported below */ } }
      return 'swap_failed'
    }
    rmSync(old, { recursive: true, force: true })
    return null
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/** Test hook: forget a finished install's error. */
export function resetCodexCliStateForTests(): void {
  inflight = null
  lastError = null
}
