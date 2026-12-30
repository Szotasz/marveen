// CODEXLOGIN1213 (CODEXCHGATE1213 D): the Codex login of one agent, run by the server in that agent's own Codex home.
//
// Two forms, both `codex login` with CODEX_HOME set to the agent's home (codexHomeFor; the user never names a path):
//   - device auth (`codex login --device-auth`): the server starts it and hands the sign-in address and the one-time code
//     to the owner's dashboard, who signs in in their own browser. Works on a headless or remote machine too.
//   - API key (`codex login --with-api-key`): the owner types it, as for a Claude Code agent's API key (owner decision,
//     Marveen 96823). The server writes it to the child's STDIN and keeps no copy: not the vault, argv, the environment,
//     a log line, an answer or agent-config.json. Codex keeps its own sign-in in the home.
//
// The one-time code is a sign-in secret: it goes to the owner's page and nowhere else (no log line, no error text). The
// "signed in" sign is only that auth.json is in the home (codexHomeLoggedIn); its content is never read.
//
// CODEXLOGOUT1213: the sign-out is `codex logout` in the same home. Measured on codex-cli 0.172.0 (a throwaway home, no
// network): the default credential store is the file (cli_auth_credentials_store = "file"), and logout removes
// auth.json with exit 0, also for a ChatGPT-shaped sign-in whose token revocation could not reach the network. With a
// network, a ChatGPT sign-in's tokens are also revoked; how long that takes is NOT measured (no live sign-in yet).
//
// NOT MEASURED LIVE (no signed-in Codex session yet, a separate GO): the exact shape of the device-auth output (the
// address and code patterns below are read from the CLI's help and common device-flow shapes, not from a run), whether
// every login form writes auth.json, and where `--with-api-key` keeps the key. The tests drive a fake `codex`.

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { codexHomeLoggedIn } from './agent-engine.js'
import { codexBinForLaunch } from './codex-cli.js'
import { logger } from '../logger.js'

export type CodexDeviceStatus = 'pending' | 'done' | 'failed' | 'expired' | 'cancelled'

export interface CodexDeviceView {
  status: CodexDeviceStatus
  /** Present while pending: where the owner signs in. */
  url?: string
  /** Present while pending: the one-time code. A sign-in secret: shown to the owner only. */
  code?: string
  error?: string
}

export interface CodexLoginDeps {
  spawn: (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess
  codexBin: string
  /** How long the address and code may take to appear. */
  readyTimeoutMs: number
  /** How long a started device login may wait for the owner before it is stopped. */
  deviceTtlMs: number
  /** How long an API-key login may run. */
  apiKeyTimeoutMs: number
  /** How long a sign-out may run (a ChatGPT sign-in's tokens are revoked over the network). */
  logoutTimeoutMs: number
}

export const defaultCodexLoginDeps = (): CodexLoginDeps => ({
  spawn: (cmd, args, opts) => nodeSpawn(cmd, args, opts),
  // CODEXINSTALL1214: the owner's MARVEEN_CODEX_BIN, else the dashboard's own install, else codex on PATH
  codexBin: codexBinForLaunch(),
  readyTimeoutMs: 20_000,
  deviceTtlMs: 15 * 60_000,
  apiKeyTimeoutMs: 60_000,
  logoutTimeoutMs: 30_000,
})

interface DeviceSession {
  status: CodexDeviceStatus
  url?: string
  code?: string
  error?: string
  child?: ChildProcess
  timer?: NodeJS.Timeout
  /** Resolves once the address and the code are read, or the start failed. */
  ready?: Promise<CodexDeviceView>
}

const sessions = new Map<string, DeviceSession>()
const OUTPUT_CAP = 64 * 1024

// eslint-disable-next-line no-control-regex
const ANSI_RX = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g
const URL_RX = /https:\/\/[^\s"'<>]+/
// a device code as device flows print it: groups of capitals and digits joined by a dash (e.g. ABCD-1234)
const CODE_RX = /\b[A-Z0-9]{4,}(?:-[A-Z0-9]{4,})+\b/

/** Reads the sign-in address and the one-time code out of the device-auth output (ANSI colours removed). */
export function parseDeviceAuthOutput(text: string): { url?: string, code?: string } {
  const plain = text.replace(ANSI_RX, '')
  const url = URL_RX.exec(plain)?.[0]?.replace(/[.,;:)\]]+$/, '')
  const withoutUrls = plain.replace(/https?:\/\/[^\s"'<>]+/g, ' ')
  const code = CODE_RX.exec(withoutUrls)?.[0]
  return { url, code }
}

/**
 * The environment of a login child: only what the CLI needs to run, plus CODEX_HOME. The server's own environment
 * (channel tokens, dashboard secrets, OPENAI_API_KEY) is not passed on.
 */
export function codexLoginEnv(home: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CODEX_HOME: home }
  // the proxy variables in both spellings: a host set up with only the lower-case one would otherwise fail the sign-in
  for (const k of ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy']) {
    if (base[k] !== undefined) env[k] = base[k]
  }
  return env
}

/**
 * Makes the agent's Codex home a 0700 directory the login may write into. Refused, not followed: a link or a
 * non-directory in the home's place, a link anywhere above it (its real path differs from its own), and an auth.json
 * that is a link or has another name (a hard link): the login would write the owner's sign-in where someone else reads.
 */
export function prepareCodexHome(home: string): void {
  try {
    const st = lstatSync(home) // lstat: a link is not a directory here, so it is refused, not followed
    if (!st.isDirectory()) throw new Error(`The Codex home ${home} is not a plain directory; the login does not use it.`)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    mkdirSync(home, { recursive: true, mode: 0o700 })
  }
  if (realpathSync(home) !== resolve(home)) throw new Error(`The Codex home ${home} is reached through a link; the login does not use it.`)
  try {
    const auth = lstatSync(join(home, 'auth.json'))
    if (!auth.isFile() || auth.nlink > 1) throw new Error(`The auth.json in the Codex home ${home} is not a plain file; the login does not use it.`)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  chmodSync(home, 0o700)
}

function view(s: DeviceSession | undefined): CodexDeviceView | null {
  if (!s) return null
  return s.status === 'pending' ? { status: s.status, url: s.url, code: s.code } : { status: s.status, ...(s.error ? { error: s.error } : {}) }
}

/** What the owner's page shows: signed in or not (never a value), and the device login in progress, if any. */
export function codexLoginStatus(home: string): { loggedIn: boolean, device: CodexDeviceView | null } {
  return { loggedIn: codexHomeLoggedIn(home), device: view(sessions.get(home)) }
}

function finish(home: string, s: DeviceSession, status: CodexDeviceStatus, error?: string): void {
  if (s.status !== 'pending') return
  s.status = status
  s.error = error
  s.url = undefined
  s.code = undefined
  if (s.timer) clearTimeout(s.timer)
  s.timer = undefined
  if (s.child && s.child.exitCode === null && s.child.signalCode === null) s.child.kill('SIGTERM')
  s.child = undefined
  logger.info({ home, status }, 'codex login: device login ended') // no address, no code
}

/**
 * Starts `codex login --device-auth` in the agent's home, or returns the one already waiting there. Resolves once the
 * address and the code are read (status pending), or with status failed when they do not appear in time.
 */
export async function startCodexDeviceLogin(home: string, deps: CodexLoginDeps = defaultCodexLoginDeps()): Promise<CodexDeviceView> {
  const running = sessions.get(home)
  if (running?.status === 'pending' && running.url && running.code) return view(running)!
  // a second start while the first still waits for its address joins it: one child per home, the same code for both
  if (running?.status === 'pending' && running.ready) return await running.ready
  prepareCodexHome(home)
  const s: DeviceSession = { status: 'pending' }
  sessions.set(home, s)
  let child: ChildProcess
  try {
    child = deps.spawn(deps.codexBin, ['login', '--device-auth'], { env: codexLoginEnv(home), stdio: ['ignore', 'pipe', 'pipe'] })
  } catch {
    finish(home, s, 'failed', 'The codex program could not be started.')
    return view(s)!
  }
  s.child = child
  logger.info({ home }, 'codex login: device login started')
  s.ready = new Promise<CodexDeviceView>((resolveView) => {
    let out = ''
    let settled = false
    const settle = (): void => { if (!settled) { settled = true; clearTimeout(ready); resolveView(view(s)!) } }
    const read = (chunk: Buffer): void => {
      if (out.length < OUTPUT_CAP) out += chunk.toString('utf-8')
      if (s.url && s.code) return
      const found = parseDeviceAuthOutput(out)
      if (found.url && found.code && s.status === 'pending') {
        s.url = found.url
        s.code = found.code
        s.timer = setTimeout(() => finish(home, s, 'expired', 'The sign-in was not finished in time. Start it again.'), deps.deviceTtlMs)
        s.timer.unref?.()
        settle()
      }
    }
    child.stdout?.on('data', read)
    child.stderr?.on('data', read)
    child.on('error', () => { finish(home, s, 'failed', 'The codex program could not be started.'); settle() })
    child.on('close', (exitCode) => {
      if (exitCode === 0 && codexHomeLoggedIn(home)) finish(home, s, 'done')
      else if (exitCode === 0) finish(home, s, 'failed', 'Codex ended the sign-in, but no login appeared in the agent\'s Codex home.')
      else finish(home, s, 'failed', `The Codex sign-in ended without a login (exit code ${exitCode ?? 'none'}).`)
      settle()
    })
    const ready = setTimeout(() => {
      finish(home, s, 'failed', 'Codex did not show a sign-in address and code in time.')
      settle()
    }, deps.readyTimeoutMs)
  })
  return await s.ready
}

/** Stops a device login that is waiting for the owner. */
export function cancelCodexDeviceLogin(home: string): boolean {
  const s = sessions.get(home)
  if (!s || s.status !== 'pending') return false
  finish(home, s, 'cancelled')
  return true
}

/**
 * Signs the agent's home in with an API key: `codex login --with-api-key`, the key written to stdin and nothing else.
 * The child's output is not read into any result or log line (it could echo the key).
 */
export async function codexApiKeyLogin(home: string, apiKey: string, deps: CodexLoginDeps = defaultCodexLoginDeps()): Promise<{ ok: true } | { ok: false, error: string }> {
  if (!apiKey || /[\r\n\0]/.test(apiKey.trim()) || !apiKey.trim()) return { ok: false, error: 'The API key is empty or holds more than one line.' }
  // one login at a time in a home: a browser sign-in still waiting there is stopped first
  const waiting = sessions.get(home)
  if (waiting?.status === 'pending') finish(home, waiting, 'cancelled')
  prepareCodexHome(home)
  let child: ChildProcess
  try {
    child = deps.spawn(deps.codexBin, ['login', '--with-api-key'], { env: codexLoginEnv(home), stdio: ['pipe', 'ignore', 'ignore'] })
  } catch {
    return { ok: false, error: 'The codex program could not be started.' }
  }
  logger.info({ home }, 'codex login: API-key login started') // no key
  const result = await new Promise<{ ok: true } | { ok: false, error: string }>((resolveResult) => {
    let settled = false
    const done = (r: { ok: true } | { ok: false, error: string }): void => { if (!settled) { settled = true; clearTimeout(timer); resolveResult(r) } }
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      done({ ok: false, error: 'The Codex API-key login did not finish in time.' })
    }, deps.apiKeyTimeoutMs)
    child.on('error', () => done({ ok: false, error: 'The codex program could not be started.' }))
    child.on('close', (exitCode) => {
      if (exitCode !== 0) return done({ ok: false, error: `The Codex API-key login failed (exit code ${exitCode ?? 'none'}).` })
      if (!codexHomeLoggedIn(home)) return done({ ok: false, error: 'Codex accepted the key, but no login appeared in the agent\'s Codex home.' })
      done({ ok: true })
    })
    child.stdin?.on('error', () => { /* the close handler reports the outcome */ })
    child.stdin?.end(`${apiKey.trim()}\n`)
  })
  logger.info({ home, ok: result.ok }, 'codex login: API-key login ended')
  return result
}

/**
 * CODEXLOGOUT1213: signs the agent's home out with `codex logout`. A browser sign-in still waiting there is stopped
 * first; the home gets the login's own checks (a link or a hard link is refused, not followed). Success only when codex
 * ends with 0 AND auth.json is gone: the server never removes the file itself. The child's output is not read.
 */
/** CODEXLOGOUT1213 (Samu 97176): every sign-out failure tells the owner what to do next. */
const LOGOUT_NEXT = ' Try again; if it still fails, report this message.'

export async function codexLogout(home: string, deps: CodexLoginDeps = defaultCodexLoginDeps()): Promise<{ ok: true } | { ok: false, error: string }> {
  const waiting = sessions.get(home)
  if (waiting?.status === 'pending') finish(home, waiting, 'cancelled')
  if (!existsSync(home)) return { ok: true } // never signed in here: nothing to remove, and no home is made for it
  prepareCodexHome(home)
  if (!codexHomeLoggedIn(home)) return { ok: true }
  let child: ChildProcess
  try {
    child = deps.spawn(deps.codexBin, ['logout'], { env: codexLoginEnv(home), stdio: ['ignore', 'ignore', 'ignore'] })
  } catch {
    return { ok: false, error: 'The codex program could not be started.' + LOGOUT_NEXT }
  }
  logger.info({ home }, 'codex login: sign-out started')
  const result = await new Promise<{ ok: true } | { ok: false, error: string }>((resolveResult) => {
    let settled = false
    const done = (r: { ok: true } | { ok: false, error: string }): void => { if (!settled) { settled = true; clearTimeout(timer); resolveResult(r) } }
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      done({ ok: false, error: 'The Codex sign-out did not finish in time.' + LOGOUT_NEXT })
    }, deps.logoutTimeoutMs)
    child.on('error', () => done({ ok: false, error: 'The codex program could not be started.' + LOGOUT_NEXT }))
    child.on('close', (exitCode) => {
      if (exitCode !== 0) return done({ ok: false, error: `The Codex sign-out failed (exit code ${exitCode ?? 'none'}).` + LOGOUT_NEXT })
      if (codexHomeLoggedIn(home)) return done({ ok: false, error: 'Codex ended the sign-out, but the login is still in the agent\'s Codex home.' + LOGOUT_NEXT })
      done({ ok: true })
    })
  })
  logger.info({ home, ok: result.ok }, 'codex login: sign-out ended')
  return result
}

/** Test-only: forget every device login (their children are stopped). */
export function resetCodexLoginSessionsForTest(): void {
  for (const [home, s] of sessions) finish(home, s, 'cancelled')
  sessions.clear()
}
