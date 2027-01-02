import { spawn } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, type Stats } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { MAIN_AGENT_ID } from '../config.js'
import { AGENTS_BASE_DIR, listAllAgentNames, readAgentEngineConfigSafe } from './agent-config.js'
import { codexHomeFor, refuseAgentWritableCodexBinary } from './agent-engine.js'
import { resolveCodexBin } from './codex-cli.js'
import { discoverCodexSources, getCodexLimits, type CodexAgentLimits, type CodexLiveError, type CodexSource } from './codex-usage.js'

type Outcome = { limits: CodexAgentLimits } | { error: CodexLiveError }

// Thrown only for a refusal whose reason is shown on the card.
class Refusal extends Error {
  constructor(readonly code: CodexLiveError) { super(code) }
}

function parseLimits(agent: string, value: any): CodexAgentLimits | null {
  const readAt = Math.floor(Date.now() / 1000)
  const windows = []
  for (const w of [value?.primary, value?.secondary]) {
    if (w == null) continue
    const { windowDurationMins: windowMinutes, usedPercent, resetsAt = null } = w
    if (!Number.isSafeInteger(windowMinutes) || windowMinutes <= 0 ||
        !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100 ||
        (resetsAt !== null && (!Number.isSafeInteger(resetsAt) || resetsAt <= 0 || resetsAt > 8640000000000))) return null
    windows.push({ windowMinutes, usedPercent, resetsAt, expired: resetsAt !== null && resetsAt <= readAt })
  }
  if (!windows.length) return null
  const planType = typeof value.planType === 'string' && /^[a-z0-9_-]{1,32}$/i.test(value.planType) ? value.planType : null
  return { agent, planType, windows, readAt, stale: false, source: 'live' }
}

// No shell, inherited dashboard environment, conversation, or diagnostic output.
function query(agent: string, bin: string, clean: string, timeout: number): Promise<Outcome> {
  return new Promise(resolveQuery => {
    const child = spawn(bin, ['app-server'], {
      cwd: clean, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { CODEX_HOME: clean, HOME: clean, TMPDIR: clean, LANG: 'C.UTF-8',
        PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) },
    })
    let result: CodexAgentLimits | null = null
    let error: CodexLiveError = 'protocol'
    let done = false
    let grace: NodeJS.Timeout | undefined
    let expected = 1
    let pending = ''
    let received = 0
    function kill() {
      if (!child.pid) return
      // The child runs in its own process group, so a stalled grandchild is reaped too.
      try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
    }
    function stop() {
      if (done) return
      done = true
      child.stdin.end()
      // Some app-server versions stay alive after EOF. Allow orderly
      // shutdown first, then reap the process group without losing a reply.
      grace = setTimeout(kill, 200)
    }
    const timer = setTimeout(() => { error = 'timeout'; stop(); kill() }, timeout)
    child.on('error', () => { error = 'failed'; stop() })
    child.stdin.on('error', stop)
    child.stdout.on('error', stop)
    child.once('close', () => {
      clearTimeout(timer)
      clearTimeout(grace)
      resolveQuery(result ? { limits: result } : { error })
    })
    function send(message: object) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (done) return
      received += chunk.length
      if (received > 1024 * 1024) return stop()
      const lines = (pending + chunk).split('\n')
      pending = lines.pop()!
      for (const line of lines) {
        if (done || !line.trim()) continue
        let msg
        try { msg = JSON.parse(line) } catch { return stop() }
        if (msg?.id !== expected || msg.method) continue
        if (msg.error || !msg.result) return stop()
        if (expected === 1) {
          expected = 2
          send({ method: 'initialized' })
          send({ id: 2, method: 'account/rateLimits/read', params: {} })
        } else {
          result = parseLimits(agent, msg.result.rateLimits)
          if (!result) error = 'invalid'
          stop()
        }
      }
    })
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'marveen', version: '1' } } })
  })
}

// Same inode, size and timestamps: nothing has written the login while it was read.
function unchanged(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}

// Identity only: the home directory's own mtime moves when Codex writes other files there.
function sameDir(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino
}

// Codex renews a ChatGPT login when the access token is near its expiry, and also
// 8 days after last_refresh, even when exp is far in the future (deliberately
// conservative). Both rules are checked with a 10 minute margin, so the live read
// is skipped before either one can apply.
const EXPIRY_MARGIN_SEC = 10 * 60
const REFRESH_AGE_SEC = 8 * 86400

function nearExpiry(login: any, nowSec: number): boolean {
  const lastRefresh = Date.parse(login?.last_refresh) / 1000
  if (nowSec - lastRefresh > REFRESH_AGE_SEC - EXPIRY_MARGIN_SEC) return true
  try {
    const payload = String(login.tokens.access_token).split('.')[1]
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return typeof exp === 'number' && exp - nowSec <= EXPIRY_MARGIN_SEC
  } catch { return false }
}

// Private copies live in one directory of ours. The sweep never looks outside it.
const SCRATCH_ROOT = 'marveen-codex-quota'
const COPY_PREFIX = 'q-'
// The sweep skips copies younger than 60 s, so a restart right after a crash
// misses them. One repeat sweep, after that guard has passed, catches them.
const REPEAT_SWEEP_MS = 120_000

// No raw-path fallback: without a real temp directory there is nothing to sweep.
function codexQuotaScratchRoot(): string | null {
  try { return join(realpathSync.native(tmpdir()), SCRATCH_ROOT) } catch { return null }
}

// The one check for the private root, used by the live path and the sweep alike:
// a real directory (not a link), owned by us, exactly 0700, and not inside any
// agent-writable path. Creates nothing. Throws a Refusal on any failure.
function checkScratchRoot(root: string, roots: Array<string | null | undefined>): void {
  const st = lstatSync(root)
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o777) !== 0o700) throw new Refusal('unsafe')
  try { refuseAgentWritableCodexBinary(root, roots) } catch { throw new Refusal('unsafe') }
}

// Creates the private root when missing, then checks it.
function privateScratchRoot(tmp: string, roots: Array<string | null | undefined>): string {
  const root = join(tmp, SCRATCH_ROOT)
  try { mkdirSync(root, { mode: 0o700 }) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
  checkScratchRoot(root, roots)
  return root
}

// Every path an agent could write to, for the writability check.
function agentRoots(sources: CodexSource[] = discoverCodexSources()): string[] {
  const roots = [AGENTS_BASE_DIR, ...sources.map(s => dirname(s.sessionsDir))]
  for (const name of listAllAgentNames()) {
    roots.push(join(AGENTS_BASE_DIR, name))
    const home = readAgentEngineConfigSafe(name).codexConfigDir
    if (home) roots.push(home)
  }
  return roots
}

// Remove the private copies a stopped dashboard left behind. Only entries that
// match our own copy name inside our own root are touched.
export function sweepCodexQuotaScratch(root: string | null = codexQuotaScratchRoot(), nowMs: number = Date.now()): void {
  if (root === null) return
  let names: string[]
  try {
    checkScratchRoot(root, agentRoots())
    names = readdirSync(root)
  } catch { return }
  for (const name of names) {
    if (!new RegExp(`^${COPY_PREFIX}[A-Za-z0-9]{6}$`).test(name)) continue
    try {
      const path = join(root, name)
      const st = lstatSync(path)
      // Own directories only, and not one a running read may still use.
      if (st.isDirectory() && st.uid === process.getuid?.() && nowMs - st.mtimeMs > 60_000) rmSync(path, { recursive: true, force: true })
    } catch { /* another process removed it */ }
  }
}

// Called once at start. A copy left by a crash just before the restart is young
// at the first sweep, so one more sweep runs later. Unref'd: it never keeps the process alive.
export function startCodexQuotaScratchSweep(): void {
  sweepCodexQuotaScratch()
  setTimeout(() => sweepCodexQuotaScratch(), REPEAT_SWEEP_MS).unref()
}

// Only what the CLI reads to answer a quota query with a ChatGPT login. Found by
// probing the local CLI (0.177.4) with fake logins: without tokens.refresh_token the
// CLI reports "authentication required" (so the key stays, empty), and without
// tokens.id_token too. account_id, auth_mode and OPENAI_API_KEY are optional for it;
// OPENAI_API_KEY and unknown fields are never copied.
function cliCopy(login: any) {
  const str = (v: unknown) => typeof v === 'string' ? v : undefined
  return {
    auth_mode: str(login.auth_mode),
    tokens: { id_token: str(login.tokens.id_token), access_token: str(login.tokens.access_token),
      refresh_token: '', account_id: str(login.tokens.account_id) },
    last_refresh: str(login.last_refresh),
  }
}

// The CLI gets a private copy of auth.json without the refresh token: it can
// read the quota with the access token but cannot renew the login. Nothing is
// ever written back, so the agent's own file is only read.
async function isolatedRead(agent: string, home: string, bin: string, scratch: string, timeout: number): Promise<Outcome> {
  const originalDir = lstatSync(home)
  const auth = join(home, 'auth.json')
  let before: Stats
  try { before = lstatSync(auth) } catch { return { error: 'no_login' } }
  if (!before.isFile()) return { error: 'no_login' }
  if (before.nlink !== 1 || !before.size) throw new Refusal('unsafe')
  const snapshot = readFileSync(auth, 'utf8')
  if (!unchanged(before, lstatSync(auth))) return { error: 'login_changed' }
  let login: any
  try { login = JSON.parse(snapshot) } catch { return { error: 'invalid' } }
  if (login === null || typeof login !== 'object' || Array.isArray(login)) return { error: 'invalid' }
  if (typeof login.tokens?.access_token !== 'string' || typeof login.tokens?.id_token !== 'string') return { error: 'no_login' }
  if (nearExpiry(login, Math.floor(Date.now() / 1000))) return { error: 'login_expiring' }
  const clean = mkdtempSync(join(scratch, COPY_PREFIX))
  try {
    writeFileSync(join(clean, 'auth.json'), JSON.stringify(cliCopy(login)), { mode: 0o600, flag: 'wx' })
    const result = await query(agent, bin, clean, timeout)
    // A login swapped or removed during the read belongs to someone else: never show this quota next to it.
    const stillSame = (() => { try { return unchanged(before, lstatSync(auth)) && sameDir(originalDir, lstatSync(home)) } catch { return false } })()
    if (!stillSame) return { error: 'login_changed' }
    return result
  } finally {
    rmSync(clean, { recursive: true, force: true })
  }
}

const active = new Map<string, Promise<Outcome>>()

export async function refreshCodexLimits(timeout = 4500): Promise<CodexAgentLimits[]> {
  const sources = discoverCodexSources()
  const roots = agentRoots(sources)
  return Promise.all(sources.map(async source => {
    const { agent } = source
    let liveError: CodexLiveError = 'failed'
    try {
      const cfg = readAgentEngineConfigSafe(agent)
      if (cfg.pending?.length || (cfg.engine !== 'codex' && agent !== MAIN_AGENT_ID)) throw new Error()
      const home = cfg.codexConfigDir || codexHomeFor(agent)
      const bin = cfg.codexBinary ?? resolveCodexBin()?.bin
      if (!bin || !isAbsolute(bin) || !isAbsolute(home) || realpathSync.native(home) !== resolve(home) ||
          !lstatSync(home).isDirectory() || dirname(source.sessionsDir) !== resolve(home)) throw new Error()
      const tmp = realpathSync.native(tmpdir())
      for (const path of [bin, process.execPath, tmp, '/usr/bin', '/bin', dirname(home)]) {
        try { refuseAgentWritableCodexBinary(path, roots) } catch { throw new Refusal('unsafe') }
      }
      const scratch = privateScratchRoot(tmp, roots)
      const executable = statSync(bin)
      if (!executable.isFile() || executable.nlink !== 1) throw new Refusal('unsafe')
      let request = active.get(home)
      if (!request) {
        request = isolatedRead(agent, home, bin, scratch, timeout).catch((err): Outcome =>
          ({ error: err instanceof Refusal ? err.code : 'failed' })).finally(() => active.delete(home))
        active.set(home, request)
      }
      const outcome = await request
      if ('limits' in outcome) return { ...outcome.limits, agent }
      liveError = outcome.error
    } catch (err) {
      liveError = err instanceof Refusal ? err.code : 'failed'
    }
    // Fail closed. The reason is a fixed code, never a child error or its output.
    const [last] = await getCodexLimits(Math.floor(Date.now() / 1000), [source])
    return { ...last, source: 'fallback' as const, liveError }
  }))
}
