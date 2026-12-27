import { spawn } from 'node:child_process'
import { closeSync, fsyncSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { MAIN_AGENT_ID } from '../config.js'
import { AGENTS_BASE_DIR, listAllAgentNames, readAgentEngineConfigSafe } from './agent-config.js'
import { codexHomeFor, refuseAgentWritableCodexBinary } from './agent-engine.js'
import { resolveCodexBin } from './codex-cli.js'
import { discoverCodexSources, getCodexLimits, type CodexAgentLimits, type CodexLiveError } from './codex-usage.js'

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

// Same inode, size and timestamps: nothing has written the login since the snapshot.
function unchanged(a: Stats, b: Stats) {
  return sameDir(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}

// Identity only: the home directory's own mtime moves when Codex writes other files there.
function sameDir(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino
}

// The CLI only ever gets a private copy of auth.json. The agent's own file is
// never linked, so a crash or truncated write in the child cannot empty it.
// A changed copy is published back only if it is a complete JSON object and
// the login has not changed meanwhile, via temp file and rename in the home.
// Residual race: a login written between the last check and the rename is
// overwritten (POSIX has no compare-and-swap for rename; see the report).
async function isolatedRead(agent: string, home: string, bin: string, scratch: string, timeout: number): Promise<Outcome> {
  const originalDir = lstatSync(home)
  const auth = join(home, 'auth.json')
  let before: Stats
  try { before = lstatSync(auth) } catch { return { error: 'no_login' } }
  if (!before.isFile()) return { error: 'no_login' }
  if (before.nlink !== 1 || !before.size) throw new Refusal('unsafe')
  const snapshot = readFileSync(auth)
  if (!unchanged(before, lstatSync(auth))) return { error: 'login_changed' }
  const clean = mkdtempSync(join(scratch, 'marveen-quota-'))
  try {
    const copy = join(clean, 'auth.json')
    writeFileSync(copy, snapshot, { mode: 0o600, flag: 'wx' })
    const result = await query(agent, bin, clean, timeout)
    const after = lstatSync(auth)
    if (!unchanged(before, after) || !sameDir(originalDir, lstatSync(home))) return { error: 'login_changed' }
    const next = readFileSync(copy)
    if (next.equals(snapshot)) return result
    if (!isJsonObject(next)) return { error: 'invalid' }
    const tmp = join(home, `.auth-${randomBytes(6).toString('hex')}.tmp`)
    try {
      writeFileSync(tmp, next, { mode: 0o600, flag: 'wx' })
      const fd = openSync(tmp, 'r')
      try { fsyncSync(fd) } finally { closeSync(fd) }
      if (!unchanged(before, lstatSync(auth))) return { error: 'login_changed' }
      renameSync(tmp, auth)
    } finally {
      rmSync(tmp, { force: true })
    }
    return result
  } finally {
    rmSync(clean, { recursive: true, force: true })
  }
}

function isJsonObject(bytes: Buffer) {
  try {
    const value = JSON.parse(bytes.toString('utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  } catch { return false }
}

const active = new Map<string, Promise<Outcome>>()

export async function refreshCodexLimits(timeout = 4500): Promise<CodexAgentLimits[]> {
  const sources = discoverCodexSources()
  const roots = [AGENTS_BASE_DIR, ...sources.map(s => dirname(s.sessionsDir))]
  for (const name of listAllAgentNames()) {
    roots.push(join(AGENTS_BASE_DIR, name))
    const home = readAgentEngineConfigSafe(name).codexConfigDir
    if (home) roots.push(home)
  }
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
      const scratch = realpathSync.native(tmpdir())
      for (const path of [bin, process.execPath, scratch, '/usr/bin', '/bin', dirname(home)]) {
        try { refuseAgentWritableCodexBinary(path, roots) } catch { throw new Refusal('unsafe') }
      }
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
