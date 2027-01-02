// CODEXINSTALL1214 (owner decision 2026-12-14 18:30): the Codex CLI, installed and updated from the dashboard.
//
// The install goes into the install root's own `.codex-cli/` folder, without root rights, on macOS and Linux alike:
// `npm ci --ignore-scripts --include=optional` from the package.json and package-lock.json in scripts/codex-cli/. The
// lockfile pins the version AND the integrity (sha512) of the package and of every platform package, and npm ci checks
// them (--include=optional: an `omit=optional` in the owner's .npmrc would drop the platform binary). The request
// carries nothing (no version, package name or path). One install runs at a time; a second one is refused (busy).
// The page gets an error class, never npm's output (a registry line may hold a credential from the owner's .npmrc).
//
// Measured 2026-12-14 (card CODEXINSTALL1214, 43053): npm ci of the pinned lock runs on macOS and on Linux as a
// non-root user; under the relay profile (macOS seatbelt) the codex under `.codex-cli/` starts, the same under store/
// does not, and the relay box cannot write `.codex-cli/`. A stated limit, NOT measured: the Linux bwrap relay box.
//
// Which codex a launch uses (resolveCodexBin, the one source): MARVEEN_CODEX_BIN when the owner set it, else the own
// install when it is there, else `codex` on PATH. The own install comes before PATH, or an update could not win over an
// older global one. The dashboard resolves the order and hands the launcher and the login the resolved path as
// MARVEEN_CODEX_BIN (codexBinForLaunch), so the status compares the very binary a launch runs.
// The own install is used only when `.codex-cli` itself is a real folder (lstat: a link there is not followed) and the
// binary's realpath stays inside its realpath (Dani 43064, D1).

import { spawn, execFile } from 'node:child_process'
import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { basename, delimiter, dirname, join, sep } from 'node:path'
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

export function onPath(name: string, envPath: string | undefined): string | null {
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
  if (ownInstallUsable(paths)) return { bin: ownCodexBin(paths), source: 'own' }
  const found = onPath('codex', env.PATH)
  return found ? { bin: found, source: 'path' } : null
}

/** `.codex-cli` is a real folder (a link there is not followed), and its codex is executable with a realpath inside it. */
export function ownInstallUsable(paths: CodexCliPaths): boolean {
  try {
    if (!lstatSync(paths.installDir).isDirectory()) return false
    const bin = ownCodexBin(paths)
    if (!isExecutable(bin)) return false
    return realpathSync(bin).startsWith(realpathSync(paths.installDir) + sep)
  } catch {
    return false
  }
}

/** The binary a Codex launch and login get, as MARVEEN_CODEX_BIN: the resolved path; when none resolves, the owner's
 *  value or `codex`, so the launcher reports the missing binary in its own words. */
export function codexBinForLaunch(env: NodeJS.ProcessEnv = process.env, paths: CodexCliPaths = defaultCodexCliPaths()): string {
  return resolveCodexBin(env, paths)?.bin ?? (env.MARVEEN_CODEX_BIN || 'codex')
}

/** x.y.z out of `codex --version` ("codex-cli 0.177.4"), or null for anything else (a pre-release, another output):
 *  that is an unknown version. */
export function parseCodexVersion(out: string): string | null {
  const m = /^codex-cli (\d+)\.(\d+)\.(\d+)$/.exec(String(out).trim())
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

export type CodexInstallError =
  | 'env_override' | 'pin_missing' | 'unsafe_dir' | 'npm_missing'
  | 'network' | 'integrity' | 'no_space' | 'npm_failed' | 'timeout'
  | 'version_mismatch' | 'swap_failed' | 'install_failed'

/** The error class of a failed npm ci, from its stderr (which stays on the server, never logged or answered). */
export function classifyNpmFailure(stderr: string): CodexInstallError {
  const s = String(stderr)
  if (/\bEINTEGRITY\b/.test(s)) return 'integrity'
  if (/\bENOSPC\b/.test(s)) return 'no_space'
  if (/\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ESOCKETTIMEDOUT)\b/.test(s)) return 'network'
  return 'npm_failed'
}

export interface CodexCliStatus {
  /** A codex the launch would use was found. */
  found: boolean
  source: CodexBinSource | null
  path: string | null
  /** Its x.y.z; null when it is unknown (no answer to --version, a pre-release, another output). */
  version: string | null
  /** The pinned x.y.z; null when scripts/codex-cli/package.json is missing or pins no exact version (pin_missing). */
  pinned: string | null
  /** found, its version known, and at least the pinned one (numerically) */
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
  /** Runs `npm ci ...` in cwd; resolves the exit code (or 'timeout' / 'missing') and stderr (for the error class). */
  npmCi: (cwd: string) => Promise<{ code: number | 'timeout' | 'missing'; stderr: string }>
}

const VERSION_TIMEOUT_MS = 10_000
const NPM_TIMEOUT_MS = 5 * 60_000
const STDERR_CAP = 64 * 1024

export const NPM_CI_ARGS = ['ci', '--ignore-scripts', '--include=optional', '--no-audit', '--no-fund', '--loglevel=error'] as const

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
    if (!npm) { resolve({ code: 'missing', stderr: '' }); return }
    const child = spawn(npm, [...NPM_CI_ARGS], { cwd, env: npmEnv(process.env), stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', (b: Buffer) => { if (stderr.length < STDERR_CAP) stderr += b.toString('utf-8') })
    let timedOut = false
    // on the time limit npm is killed, and the result waits for its exit, so the staging folder is removed after it
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, NPM_TIMEOUT_MS)
    child.on('error', () => { clearTimeout(timer); resolve({ code: 'missing', stderr: '' }) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: timedOut ? 'timeout' : (code ?? 1), stderr }) })
  }),
})

/** CODEXWEBSEARCH1224: the Codex the web search of a sandboxed agent was measured on; scripts/codex-agent.sh holds the
 *  same limit at the start. Not the pin: the pin moves with every update, this moves only with a new measurement. */
export const CODEX_WEB_SEARCH_MIN = '0.177.4'

/** Whether `bin` may start with the web search switch on, and the version it gave. An unknown version (no binary, no
 *  answer, a pre-release) may not. */
export async function codexWebSearchSupport(bin: string, deps: Pick<CodexCliDeps, 'version'> = defaultCodexCliDeps()): Promise<{ ok: boolean; version: string | null }> {
  let version: string | null = null
  try { version = parseCodexVersion(await deps.version(bin)) } catch { version = null }
  return { ok: version !== null && compareVersions(version, CODEX_WEB_SEARCH_MIN) >= 0, version }
}

/** Whether a closed agent's web search may be turned on, and started with, on this system: macOS only for now.
 *  Asked where the switch is saved and where the agent starts, never where the stored switch is read, so a switch that
 *  is already on can always be turned off. */
export function codexWebSearchOnThisSystem(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin'
}

export const CODEX_WEB_SEARCH_MACOS_ONLY = 'The web search of a closed Codex agent works only on macOS for now.'

let inflight: Promise<CodexCliStatus> | null = null
let lastError: CodexInstallError | null = null

export async function codexCliStatus(deps: CodexCliDeps = defaultCodexCliDeps()): Promise<CodexCliStatus> {
  // A missing or unreadable pin is a status (the page says pin_missing), not a failed request.
  let pinned: string | null = null
  try { pinned = pinnedCodexVersion(deps.paths) } catch { pinned = null }
  const at = resolveCodexBin(deps.env, deps.paths)
  let version: string | null = null
  if (at) {
    try { version = parseCodexVersion(await deps.version(at.bin)) } catch { version = null }
  }
  return {
    found: at !== null,
    source: at?.source ?? null,
    path: at?.bin ?? null,
    version,
    pinned,
    current: version !== null && pinned !== null && compareVersions(version, pinned) >= 0,
    canInstall: !deps.env.MARVEEN_CODEX_BIN,
    installing: inflight !== null,
    lastError,
  }
}

/** Installs (or updates to) the pinned Codex CLI into `.codex-cli/`. While one runs, another call is refused: null
 *  (the route answers 409). */
export function installCodexCli(deps: CodexCliDeps = defaultCodexCliDeps()): Promise<CodexCliStatus> | null {
  if (inflight) return null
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
  // D1: `.codex-cli` is a real folder or not there; a link (or a file) in its place is refused, not followed or replaced.
  try {
    if (!lstatSync(installDir).isDirectory()) return 'unsafe_dir'
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return 'unsafe_dir'
  }
  // A fresh folder in the same parent (.codex-cli.tmp-*): npm ci fills it, and only a working codex of exactly the
  // pinned version replaces the installed one.
  sweepLeftovers(installDir)
  let staging: string | null = null
  try {
    staging = mkdtempSync(`${installDir}.tmp-`)
    copyFileSync(join(pinDir, 'package.json'), join(staging, 'package.json'))
    copyFileSync(join(pinDir, 'package-lock.json'), join(staging, 'package-lock.json'))
    const { code, stderr } = await deps.npmCi(staging)
    if (code === 'missing') return 'npm_missing'
    if (code === 'timeout') return 'timeout'
    if (code !== 0) return classifyNpmFailure(stderr)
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
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOSPC' ? 'no_space' : 'install_failed'
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true })
  }
}

/** The folders an interrupted install left beside `.codex-cli` (a dashboard stopped during npm ci or the swap): every
 *  `.codex-cli.tmp-*`, and the `.codex-cli.old-*` ones while `.codex-cli` itself is a real folder (without it, an
 *  `.old-*` may be the only copy of the earlier install, so it stays). Only one install runs at a time, so none of them
 *  is in use. Best effort: a folder that cannot be removed does not stop the install. */
function sweepLeftovers(installDir: string): void {
  const parent = dirname(installDir)
  const name = basename(installDir)
  let installed = false
  try { installed = lstatSync(installDir).isDirectory() } catch { installed = false }
  let entries: string[] = []
  try { entries = readdirSync(parent) } catch { return }
  for (const entry of entries) {
    if (!entry.startsWith(`${name}.tmp-`) && !(installed && entry.startsWith(`${name}.old-`))) continue
    try { rmSync(join(parent, entry), { recursive: true, force: true }) } catch (err) {
      logger.warn({ err }, 'codex cli install: a leftover folder could not be removed')
    }
  }
}

/** Test hook: forget a finished install's error. */
export function resetCodexCliStateForTests(): void {
  inflight = null
  lastError = null
}
