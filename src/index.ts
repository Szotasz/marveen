import {
  readFileSync,
  readlinkSync,
  realpathSync,
  unlinkSync,
  mkdirSync,
  openSync,
  closeSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { ensureInboundSigKey } from './inbound-sig.js'
import { execFileSync } from 'node:child_process'
import { runLsof } from './lsof.js'
import type { Server as HttpServer } from 'node:http'
import { PROJECT_ROOT, STORE_DIR, PID_FILENAME, WEB_PORT, MAIN_AGENT_ID, BOT_NAME, RESPAWN_ENABLED, HEARTBEAT_AGENT_ENABLED } from './config.js'
import { getEffectiveSettingValue } from './settings-store.js'
import { parseStoreWatchExclude } from './config-registry.js'
import { ownerAlertChatOverride, resolveOwnerChatId } from './owner-chat.js'
import { initDatabase, getDb, backfillEmbeddings } from './db.js'
import { runDecaySweep, runDailyDigest, armDailyDigest } from './memory.js'
import { scheduleDecaySweep } from './decay-schedule.js'
import { DECAY_SWEEP_INTERVAL_MS } from './db.js'
import { initHeartbeat, stopHeartbeat, ensureHeartbeatWorkerHidden } from './heartbeat.js'
import { ensureHeartbeatAgent, shouldBootHeartbeatAgent, HEARTBEAT_AGENT_NAME } from './web/heartbeat-agent-scaffold.js'
import { startAgentProcess } from './web/agent-process.js'
import { recordDashboardNode } from './web/bash-sandbox.js'
import { recordHookPython } from './web/gate-launcher.js'
import { logGatePython } from './web/gate-block-render.js'
import { runLogRotationSweep, LOG_ROTATION_SWEEP_MS } from './web/log-rotation.js'
import { sweepScheduledRunSnapshots } from './web/scheduled-run-snapshot.js'
import { renameSharedCredentialsIfSafe, fleetTokenBootPass } from './web/claude-credentials-guard.js'
import { startWebServer } from './web.js'
import { removeCredentialTmpLeftovers } from './web/agent-package/remote.js'
import { flushPendingPackageNotices, reapInterruptedPackageInstalls } from './web/agent-package/install.js'
import { removeOrphanUpdatingTraces } from './web/agent-package/update.js'
import { noteOwnPendingAlertsAtShutdown, notifyOwner } from './notify.js'
import { endAllDetachedGroups } from './web/detached-groups.js'
import { logger } from './logger.js'
import { sweepBranchReflog } from './action-log.js'
import { startSpawnBroker } from './web/spawn-broker.js'
import { startInviteMonitor, stopInviteMonitor } from './web/channel-invites.js'
import { ensureDiscordChannelGroup } from './web/discord-group-bootstrap.js'
import { startChannelRequestWatcher, stopChannelRequestWatcher } from './web/channel-request-watcher.js'
import { startStoreWatcher, stopStoreWatcher } from './store-watcher.js'
import { startSettingsHealth } from './settings-health.js'
import { noticeNetTargetDrift } from './net-target-notice.js'
import { AGENTS_BASE_DIR, agentDir, listAgentNames, listAllAgentNames, readFileOr } from './web/agent-config.js'
import { loadRoleFile, watchRoleFile } from './kanban-roles.js'
import { migrateSenderRoleGates } from './web/sender-role-gate-store.js'
import { hasCodexTrace, migrateEngineBoundary } from './web/agent-engine-boundary.js'
import { mergeAutonomyConfigAtBoot } from './web/autonomy-config-boot.js'
import {
  acquirePortLock,
  acquirePidfileLock,
  writeBufferFully,
  DeferToPeerError,
  type ProcessLockContext,
  type PidfileLockContext,
} from './process-lock.js'

const BANNER = `
 ██████╗██╗      █████╗ ██╗   ██╗██████╗ ███████╗
██╔════╝██║     ██╔══██╗██║   ██║██╔══██╗██╔════╝
██║     ██║     ███████║██║   ██║██║  ██║█████╗
██║     ██║     ██╔══██║██║   ██║██║  ██║██╔══╝
╚██████╗███████╗██║  ██║╚██████╔╝██████╔╝███████╗
 ╚═════╝╚══════╝╚═╝  ╚═╝ ╚═════╝ ╚═════╝╚══════╝
 ██████╗██╗      █████╗ ██╗    ██╗
██╔════╝██║     ██╔══██╗██║    ██║
██║     ██║     ███████║██║ █╗ ██║
██║     ██║     ██╔══██║██║███╗██║
╚██████╗███████╗██║  ██║╚███╔███╔╝
 ╚═════╝╚══════╝╚═╝  ╚═╝ ╚══╝╚══╝  (lite)
`

const PID_FILE = join(STORE_DIR, PID_FILENAME)
// Hard-kill timeout: if graceful shutdown (HTTP drain + releaseLock) has not
// finished in this window, exit so launchd's KeepAlive isn't blocked by a
// hung socket. closeAllConnections (Node 18.2+) normally drains in ms, but
// a browser tab holding a chunked response might still stall close().
const SHUTDOWN_HARD_KILL_MS = 5000
// Match own-UID node processes whose argv contains the dashboard binary
// path, followed by whitespace or end-of-string. The delimiters are load-
// bearing: without them, `\b` matched `dist/index.js.map`, `dist/index.js.bak`
// and other sibling files, and unrelated editor/bundler processes touching
// those files would get SIGKILLed on startup.
const DASHBOARD_BINARY_PATTERN = /(?:^|[\s/])(?:dist\/index\.js|src\/index\.ts)(?:\s|$)/

// Own-install affinity guard for the takeover kill. The binary pattern alone
// matches ANY Marveen dashboard argv of the same UID -- including a SECOND
// install's live process (federation makes multi-install machines a supported
// reality, and dev/test copies always existed). Only processes that belong to
// THIS install may be taken over: an absolute argv must contain PROJECT_ROOT,
// a relative argv ("node dist/index.js" via npm start) must have its cwd
// inside PROJECT_ROOT. A process we cannot attribute is left alone -- failing
// to reclaim our own port surfaces as EADDRINUSE (handled downstream), while
// killing a stranger's dashboard would be silent data-plane damage.
function processCwd(pid: number): string | null {
  try {
    // Linux: cheap and exact.
    return readlinkSync(`/proc/${pid}/cwd`)
  } catch { /* not Linux or no access; try lsof (macOS) */ }
  // Resolved-path lsof (LSOFPATH805): a bare `lsof` was command-not-found under
  // the launchd PATH and silently returned null on the live box.
  const raw = runLsof(['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], 2000)
  if (raw == null) return null
  const line = raw.split('\n').find((l) => l.startsWith('n'))
  return line ? line.slice(1) : null
}

function argvBelongsToThisInstall(argv: string, pid: number): boolean {
  // Boundary-suffixed so /path/marveen never matches /path/marveen2.
  if (argv.includes(PROJECT_ROOT + '/')) return true
  const cwd = processCwd(pid)
  return cwd !== null && (cwd === PROJECT_ROOT || cwd.startsWith(PROJECT_ROOT + '/'))
}

// Build the I/O surface used by process-lock.ts. Kept here so the pure
// module stays testable with a mock ctx and never imports node:child_process
// or node:fs directly.
function buildProcessLockContext(): ProcessLockContext {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  // realpath so this compares equal against /proc/<pid>/cwd, which the
  // kernel always reports fully symlink-resolved -- an un-resolved
  // PROJECT_ROOT (e.g. reached via a symlinked path) would otherwise never
  // match even for our own genuine predecessor.
  let selfProjectRoot: string | null
  try {
    selfProjectRoot = realpathSync(PROJECT_ROOT)
  } catch {
    selfProjectRoot = null
  }
  return {
    currentPid: process.pid,
    uid,
    selfProjectRoot,
    getProcessCwd(pid: number): string | null {
      // Resolve the PID's cwd on BOTH platforms via the shared processCwd
      // helper: /proc on Linux, `lsof -a -p <pid> -d cwd` on macOS. A previous
      // version was /proc-only, which returned null for every pid on macOS (no
      // /proc) and silently disabled the byBinary single-instance reclaim on
      // the production platform. realpath the result so it compares equal to
      // selfProjectRoot (also realpath'd) -- two different-looking paths to the
      // same directory (symlink / bind mount) must still match. If the path is
      // gone by the time we realpath, fall back to the raw value.
      const cwd = processCwd(pid)
      if (cwd == null) return null
      try {
        return realpathSync(cwd)
      } catch {
        return cwd
      }
    },
    listPortHolders(port: number): number[] {
      // Resolved-path lsof (LSOFPATH805): under the launchd PATH the old bare
      // `lsof -ti` was command-not-found and silently returned [], so this
      // port-holder probe -- which the single-instance reclaim depends on --
      // found no one on the live box. runLsof resolves an absolute lsof and
      // warns loudly if none exists rather than returning a silent empty.
      const raw = (runLsof(['-ti', `:${port}`], 3000) ?? '').trim()
      if (!raw) return []
      return raw.split('\n').map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isFinite(n) && n > 0)
    },
    listOwnProcessesMatching(pattern: RegExp): number[] {
      // `ps -A -o pid=,uid=,args=` emits `<pid> <uid> <full argv>` per row.
      // Filter to own-UID rows whose argv matches `pattern`. Known edge
      // case: an argv that contains a literal newline will be split across
      // physical lines; such rows are dropped. Not a practical concern for
      // node/tsx invocations, but worth noting.
      try {
        const raw = execFileSync('/bin/ps', ['-Ao', 'pid=,uid=,args='], { timeout: 3000, encoding: 'utf-8' })
        const out: number[] = []
        for (const line of raw.split('\n')) {
          const trimmed = line.trimStart()
          if (!trimmed) continue
          const m = trimmed.match(/^(\d+)\s+(\d+)\s+(.*)$/)
          if (!m) continue
          const pid = parseInt(m[1], 10)
          const rowUid = parseInt(m[2], 10)
          const argv = m[3]
          if (!Number.isFinite(pid) || pid <= 0) continue
          if (pid === process.pid) continue
          if (uid != null && rowUid !== uid) continue
          if (!pattern.test(argv)) continue
          if (!argvBelongsToThisInstall(argv, pid)) continue
          out.push(pid)
        }
        return out
      } catch {
        return []
      }
    },
    getProcessCommand(pid: number): string | null {
      try {
        return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='], { timeout: 2000, encoding: 'utf-8' }).trim() || null
      } catch {
        return null
      }
    },
    processBelongsToThisInstall(pid: number): boolean {
      // The same attribution the binary-pattern path applies in
      // listOwnProcessesMatching: argv under PROJECT_ROOT, or cwd under it.
      // A PID that is gone (no argv) is not ours to signal.
      try {
        const argv = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'args='], { timeout: 2000, encoding: 'utf-8' }).trim()
        return argv !== '' && argvBelongsToThisInstall(argv, pid)
      } catch {
        return false
      }
    },
    getProcessUid(pid: number): number | null {
      try {
        const out = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'uid='], { timeout: 2000, encoding: 'utf-8' }).trim()
        const parsed = parseInt(out, 10)
        return Number.isFinite(parsed) ? parsed : null
      } catch {
        return null
      }
    },
    signal(pid: number, sig): 'sent' | 'gone' {
      try {
        process.kill(pid, sig as NodeJS.Signals | 0)
        return 'sent'
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'ESRCH') return 'gone'
        // EPERM and others: the process exists but we can't probe. Rethrow
        // so callers treat it as "still alive".
        throw err
      }
    },
    sleep(ms: number): Promise<void> {
      return new Promise((resolve) => setTimeout(resolve, ms))
    },
    log: {
      info: (obj, msg) => logger.info(obj, msg),
      warn: (obj, msg) => logger.warn(obj, msg),
      error: (obj, msg) => logger.error(obj, msg),
    },
  }
}

function readRecordedPidFrom(path: string): number | null {
  try {
    const raw = readFileSync(path, 'utf-8').trim()
    // Strict parse: only pure digits. Guards against truncated writes
    // ("12345" partially landed as "1"), empty files from a crash between
    // openSync and writeSync, or accidental free-form content.
    if (!/^\d+$/.test(raw)) return null
    const parsed = parseInt(raw, 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  } catch {
    return null
  }
}

// Legitimacy check for the PID recorded in the pidfile. True only if the PID
// looks like a previous dashboard instance (own UID + node/tsx + argv
// matches the binary pattern). Prevents the acquire loop from SIGTERMing an
// unrelated process whose PID happens to appear in a stale pidfile (PID
// recycling on long-lived systems is routine).
function isLegitimateDashboardPid(pid: number, procCtx: ProcessLockContext): boolean {
  const cmd = procCtx.getProcessCommand(pid)
  if (cmd == null) return false
  if (procCtx.uid != null) {
    const ownerUid = procCtx.getProcessUid(pid)
    if (ownerUid == null || ownerUid !== procCtx.uid) return false
  }
  if (!/node|tsx/i.test(cmd)) return false
  const matches = procCtx.listOwnProcessesMatching(DASHBOARD_BINARY_PATTERN)
  return matches.includes(pid)
}

function buildPidfileLockContext(procCtx: ProcessLockContext): PidfileLockContext {
  return {
    tryCreateExclusive(path, pid) {
      try {
        const fd = openSync(path, 'wx')
        try {
          // Short-writes can legally return fewer bytes than requested.
          // writeBufferFully loops until the buffer is fully drained; if
          // we crash mid-write the file is left truncated and
          // readRecordedPidFrom will reject it as non-digits.
          writeBufferFully(
            (b, off, len) => writeSync(fd, b, off, len),
            Buffer.from(String(pid)),
          )
        } finally {
          closeSync(fd)
        }
        return 'created'
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return 'exists'
        throw err
      }
    },
    readRecordedPid(path) {
      return readRecordedPidFrom(path)
    },
    unlinkIfMatches(path, expected) {
      // Re-read just before unlink so a third party's freshly-won lock
      // (O_EXCL'd after our SIGTERM'd predecessor exited) survives. Not
      // atomic w.r.t. an interleaved rewrite: if the file is rewritten
      // between our read and the unlink, we could still delete the new
      // file. The winning side's openSync('wx') is atomic, so the worst
      // case is a spurious removal plus one more acquire-loop iteration,
      // not a double-acquire.
      try {
        const raw = readFileSync(path, 'utf-8').trim()
        const current: number | null = /^\d+$/.test(raw) ? parseInt(raw, 10) : null
        if (current !== expected) return
        unlinkSync(path)
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return
        throw err
      }
    },
    probeAlive(pid) {
      try {
        process.kill(pid, 0)
        return true
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'ESRCH') return false
        // Non-ESRCH: rethrow so the caller is conservative (assumes alive).
        throw err
      }
    },
    sendTerm(pid) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'ESRCH') return
        throw err
      }
    },
    isLegitimatePredecessor(pid) {
      return isLegitimateDashboardPid(pid, procCtx)
    },
    sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms))
    },
    log: {
      info: (obj, msg) => logger.info(obj, msg),
      warn: (obj, msg) => logger.warn(obj, msg),
      error: (obj, msg) => logger.error(obj, msg),
    },
  }
}

// Fresh-startup race short-circuit. When two dashboard processes start
// near-simultaneously, acquirePortLock would see the loser's peer as a
// zombie (alive + binary-pattern match, but not yet listening on the port)
// and SIGKILL it before the peer ever got a chance to install its signal
// handlers. That's exactly the "startup race kills the winner mid-init"
// scenario. Check the pidfile FIRST: if it already records a legitimate
// alive peer that isn't listening on the port yet, the peer is mid-init
// and we're the loser -- defer.
function checkFreshStartupRace(procCtx: ProcessLockContext): void {
  const recorded = readRecordedPidFrom(PID_FILE)
  if (recorded == null || recorded === process.pid) return

  let alive = false
  try {
    const out = procCtx.signal(recorded, 0)
    alive = out === 'sent'
  } catch {
    // Probe failed (e.g. EPERM). We cannot positively detect the race, so
    // we fall through to acquirePortLock which will SIGTERM the matching
    // binary-pattern process. That peer's early signal handler (installed
    // before acquireLock in main) runs graceful shutdown, so even if the
    // peer was mid-init the state is flushed cleanly rather than lost.
    return
  }
  if (!alive) return

  if (!isLegitimateDashboardPid(recorded, procCtx)) return

  // If the peer already holds the listening port, it's a fully-up
  // predecessor (not a mid-init winner). acquirePortLock will handle it.
  const portHolders = procCtx.listPortHolders(WEB_PORT)
  if (portHolders.includes(recorded)) return

  throw new DeferToPeerError(recorded)
}

async function acquireLock(): Promise<void> {
  mkdirSync(STORE_DIR, { recursive: true })

  const procCtx = buildProcessLockContext()

  // Defer BEFORE we start killing things: if the pidfile records a peer
  // that is alive, legitimate, and not yet on the port, we're the loser
  // of a fresh-startup race -- exit 0 without disturbing the winner.
  checkFreshStartupRace(procCtx)

  // Kill any previous instance(s) next: anything holding WEB_PORT, and
  // anything running the dashboard binary (for the zombie case where the
  // port was released but the process survived). The pidfile alone can
  // lie under launchd KeepAlive because each restart overwrites it.
  await acquirePortLock(WEB_PORT, procCtx, { binaryPattern: DASHBOARD_BINARY_PATTERN })

  // Atomic O_EXCL claim on PID_FILE. Serializes any two fresh startups
  // that race past the port check. `onLiveLegitimate: 'defer'` is a
  // belt-and-braces backup -- checkFreshStartupRace above should have
  // already caught the common case, but if the winner wrote its pidfile
  // between those two checks, defer here too.
  await acquirePidfileLock(PID_FILE, process.pid, buildPidfileLockContext(procCtx), {
    onLiveLegitimate: 'defer',
  })
}

// Delete the PID file ONLY if it still points at this process. A zombie
// shutdown path must not nuke the successor's pidfile after the successor
// already overwrote it.
function releaseLock(): void {
  try {
    const recordedPid = readRecordedPidFrom(PID_FILE)
    if (recordedPid !== process.pid) return
    unlinkSync(PID_FILE)
  } catch {
    // best-effort: the pidfile may already be gone (successor unlinked it)
  }
}

// Module-scope runtime state + shutdown hook. Kept out of main() so the
// main().catch handler can reach shutdown when an async init step rejects
// after partial state was already wired up (e.g. initDatabase throws after
// acquireLock wrote the pidfile -- we still need to drop the heartbeat /
// digest timers and release the pidfile on the way out).
let stopDecaySweep: (() => void) | null = null
let digestTimer: NodeJS.Timeout | null = null
let logRotationInterval: NodeJS.Timeout | null = null
let scheduledRunSnapshotSweepInterval: NodeJS.Timeout | null = null
let actionLogReflogInterval: NodeJS.Timeout | null = null
let heartbeatStarted = false
let webServer: HttpServer | null = null
let shuttingDown = false
let exitCode = 0

const shutdown = (): void => {
  if (shuttingDown) return
  try {
    shuttingDown = true
    logger.info('Leallitas...')
    // DETACHEDSHUTDOWN1007: the command-task and pre-check groups run DETACHED
    // (outside our process group), so neither launchd nor our own exit ends
    // them, and their timeout timers die with us. End them first.
    try { endAllDetachedGroups('dashboard shutdown') } catch (err) { logger.warn({ err }, 'endAllDetachedGroups threw during shutdown') }
    if (heartbeatStarted) {
      try { stopHeartbeat() } catch (err) { logger.warn({ err }, 'stopHeartbeat threw during shutdown') }
    }
    try { stopInviteMonitor() } catch (err) { logger.warn({ err }, 'stopInviteMonitor threw during shutdown') }
    try { stopChannelRequestWatcher() } catch (err) { logger.warn({ err }, 'stopChannelRequestWatcher threw during shutdown') }
    try { stopStoreWatcher() } catch (err) { logger.warn({ err }, 'stopStoreWatcher threw during shutdown') }
    // NOTIFYOWNMEMQ1219: the dashboard's own alerts held in memory end with the process; the count goes to the log.
    try { noteOwnPendingAlertsAtShutdown() } catch (err) { logger.warn({ err }, 'noteOwnPendingAlertsAtShutdown threw during shutdown') }
    if (stopDecaySweep) stopDecaySweep()
    if (digestTimer) clearTimeout(digestTimer)
    if (logRotationInterval) clearInterval(logRotationInterval)
    if (scheduledRunSnapshotSweepInterval) clearInterval(scheduledRunSnapshotSweepInterval)
    if (actionLogReflogInterval) clearInterval(actionLogReflogInterval)

    const hardKill = setTimeout(() => {
      logger.warn({ timeoutMs: SHUTDOWN_HARD_KILL_MS }, 'Graceful shutdown timeout, hard exit')
      releaseLock()
      process.exit(exitCode || 1)
    }, SHUTDOWN_HARD_KILL_MS)

    if (webServer) {
      try { webServer.closeIdleConnections?.() } catch { /* older node */ }
      try { webServer.closeAllConnections?.() } catch { /* older node */ }
      webServer.close(() => {
        clearTimeout(hardKill)
        releaseLock()
        process.exit(exitCode)
      })
    } else {
      // Early shutdown, before startWebServer ran. Nothing to drain.
      clearTimeout(hardKill)
      releaseLock()
      process.exit(exitCode)
    }
  } catch (err) {
    logger.error({ err }, 'Shutdown threw, exiting anyway')
    releaseLock()
    process.exit(1)
  }
}

async function main(): Promise<void> {
  console.log(BANNER)

  // Install signal handlers EARLIEST so we can respond cleanly to SIGTERM
  // during init. Required to close the fresh-startup race: a concurrent
  // startup will SIGTERM this process via acquirePortLock's binary-pattern
  // kill; without an early handler, default SIGTERM behavior terminates
  // us mid-init with no chance to flush SQLite WAL or drop the pidfile.
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('uncaughtException', (err) => {
    logger.error({ err }, 'uncaughtException')
    exitCode = 1
    shutdown()
  })
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'unhandledRejection')
  })

  await acquireLock()

  // HMACINBOUND1125: the inbound signature key first, so every row this process writes is signed and the
  // channel coordinator (a separate process) finds the key when it writes its next handoff row.
  if (!ensureInboundSigKey()) logger.error('inbound signature key could not be created (store/.inbound-sig-key): rows are written unsigned and no row gets the owner\'s voice')
  // Database
  initDatabase()
  // The owner's role table: which agent may take which card. No file: the rule is off.
  const roleFile = join(STORE_DIR, 'szereptabla.json')
  watchRoleFile(() => loadRoleFile(getDb(), roleFile, listAllAgentNames(), [MAIN_AGENT_ID, BOT_NAME]), roleFile)
  startSpawnBroker()
  logger.info('Adatbazis inicializalva')

  // WDSANDBOXNODE1119: the node this dashboard runs on, for scripts/watchdog.sh (its PATH may not hold it, e.g. nvm).
  // A failure is only logged: the watchdog then falls back to the node on its PATH, as before.
  try {
    if (recordDashboardNode()) logger.info({ node: process.execPath }, 'dashboard node recorded for the watchdog')
  } catch (err) {
    logger.warn({ err }, 'dashboard node not recorded; the watchdog uses the node on its PATH')
  }
  // HOOKFAILCLOSED1202: the python3 the gate launcher runs python gates with (never the agent's PATH).
  try {
    if (recordHookPython()) logger.info('hook python recorded for the gate launcher')
  } catch (err) {
    logger.warn({ err }, 'hook python not recorded; the gate launcher tries the system locations')
  }
  // GSHAREDFOLDERGATE1219 (F1): the interpreter the dashboard checks gate-shaped approval requests with, and its
  // version, in the log; not awaited, so it never holds the start.
  void logGatePython()

  // MIOAGENTINSTALL1114 T3: an atomic write of the agent package credential interrupted between write and rename
  // leaves its tmp file (holding the token) in the store; nothing else ever removes it.
  try {
    const removed = removeCredentialTmpLeftovers()
    if (removed > 0) logger.info({ removed }, 'agent package credential: interrupted-write leftovers removed')
  } catch (err) {
    logger.warn({ err }, 'agent package credential leftover cleanup did not run')
  }

  // MIOAGENTINSTALL1114 (plan 7.3, M17): an agent package install interrupted by a crash or a kill. Before ANY agent
  // is walked or started (the heartbeat start below is the first): the unfinished folder is set aside, an orphan or
  // bad marker is removed or moved aside, and the hidden list the watchdog reads is written (also when it is empty).
  // acquireLock above made this the only dashboard on this store, so no running install can be in between.
  try {
    const reaped = reapInterruptedPackageInstalls()
    if (reaped.setAside + reaped.removedMarkers + reaped.badMarkers + reaped.blocked > 0) logger.warn({ reaped }, 'agent package installs: interrupted-install cleanup')
  } catch (err) {
    logger.error({ err }, 'agent package interrupted-install cleanup did not run')
  }
  // MIOAGENTB4-1122 (plan 8.4, D11, Samu (2)): the trace of an interrupted package UPDATE of an agent that no longer
  // exists goes; a living agent's trace stays until its next successful apply.
  try {
    const removed = removeOrphanUpdatingTraces((n) => listAgentNames().includes(n))
    if (removed > 0) logger.info({ removed }, 'agent package update traces of removed agents deleted')
  } catch (err) {
    logger.warn({ err }, 'agent package update trace cleanup did not run')
  }

  // GROMZOGATECONF1030 (c): the sub-agents' sender-role gates move from their own agent-config.json (which the agent
  // can write) into the store, which only the dashboard writes. Once: an existing store file means it is done.
  try {
    const moved = migrateSenderRoleGates(listAgentNames(), (n) => JSON.parse(readFileOr(join(agentDir(n), 'agent-config.json'), '{}')))
    if (moved) logger.info({ agents: moved }, 'sender-role gates moved to store/agent-sender-role-gates.json (once)')
  } catch (err) {
    logger.error({ err }, 'sender-role gate migration failed')
  }

  // CODEXCONFHATAR1212: the agents' engine boundary (engine, codexSandbox, codexIdentity, codexConfigDir) moves from
  // their own agent-config.json into the store. Once: an existing store file means it is done. A full-access value, or
  // an engine the file gives beside a Codex trace, comes over as pending: that agent waits for the owner.
  try {
    const moved = migrateEngineBoundary(listAgentNames(), (n) => JSON.parse(readFileOr(join(agentDir(n), 'agent-config.json'), '{}')),
      (n) => hasCodexTrace(n, agentDir(n)))
    if (moved) {
      const pending = Object.entries(moved).filter(([, r]) => r.pending?.length).map(([n, r]) => ({ name: n, pending: r.pending }))
      logger.info({ agents: Object.keys(moved), pending }, 'engine boundary moved to store/agent-engine-boundary.json (once)')
      if (pending.length) logger.warn({ pending }, 'engine boundary: these agents wait for the owner before they start again')
    }
  } catch (err) {
    logger.error({ err }, 'engine boundary migration failed')
  }

  // EMAILMAX3-1115: the autonomy-config seed merge (new categories; email_send ceiling 2 -> 3 only from the
  // factory 2, the level untouched), the same script update.sh runs. Here it lands on the restart that
  // brings the new dist. Idempotent; a failure is logged and the config stays as it was.
  try {
    const merged = await mergeAutonomyConfigAtBoot()
    if (merged?.wrote) logger.info({ merge: merged.line }, 'autonomy-config.json merged from the seed')
  } catch (err) {
    logger.warn({ err }, 'autonomy-config seed merge did not run; the file is unchanged')
  }

  // Backfill embeddings for memories saved before Ollama was available.
  // Fire-and-forget: a missing or slow Ollama instance must not block startup.
  backfillEmbeddings().then(({ embedded, attempted, failed }) => {
    if (embedded > 0) logger.info({ count: embedded, attempted, failed }, 'Embedding backfill befejezve')
  }).catch(err => logger.warn({ err }, 'Embedding backfill hiba (Ollama nem elerheto)'))

  // Memory decay (24h cycle). The first sweep is deferred: it is synchronous
  // database work (prune + checkpoint, possibly VACUUM) and used to hold the
  // dashboard port closed for seconds on every start.
  stopDecaySweep = scheduleDecaySweep(runDecaySweep, DECAY_SWEEP_INTERVAL_MS)
  logger.info('Memoria leepulesi ciklus beallitva (24 oras, az elso sopres 60 mp mulva)')

  // Log rotation (LOGROTATE910): copytruncate on the launcher-redirected
  // logs, size-capped, hourly check. Runs inside the dashboard so every
  // platform gets it without launchd/systemd/cron wiring.
  runLogRotationSweep()
  logRotationInterval = setInterval(runLogRotationSweep, LOG_ROTATION_SWEEP_MS)

  // Scheduled-task run snapshot retention (SCHEDPROMPTREF917): same hourly
  // cadence as log rotation, 7-day age cutoff with a per-task floor of the
  // most recent 20 (see scheduled-run-snapshot.ts).
  sweepScheduledRunSnapshots()
  scheduledRunSnapshotSweepInterval = setInterval(() => sweepScheduledRunSnapshots(), LOG_ROTATION_SWEEP_MS)

  // Action log (#2838): every move of the install's main branch, read from git's own reflog, so a merge or update
  // made outside any agent session is recorded too. Idempotent; same hourly cadence.
  const sweepActionReflog = () => {
    const added = sweepBranchReflog(PROJECT_ROOT)
    if (added > 0) logger.info({ added }, 'action-log: main moves recorded from the reflog')
  }
  sweepActionReflog()
  actionLogReflogInterval = setInterval(sweepActionReflog, LOG_ROTATION_SWEEP_MS)

  // Daily digest at 23:00 local time, re-armed after every run (armDailyDigest)
  // so a daylight-saving change does not shift it and a failing run does not stop
  // it. The handle is kept so shutdown can drop it.
  function scheduleDailyDigest() {
    // Resolved per run, not captured once: a wizard install pairs AFTER boot,
    // so a value read at startup would stay the placeholder for the life of
    // the process and the first digest would go nowhere.
    const runDigest = () => {
      const chatId = ownerAlertChatOverride('telegram') ?? resolveOwnerChatId()
      if (!chatId) {
        logger.warn('Napi naplo kihagyva: nincs gazda-chat (nincs ALLOWED_CHAT_ID es nincs parositott csatorna)')
        return
      }
      runDailyDigest(chatId).catch((err) => logger.error({ err }, 'Napi naplo hiba'))
    }
    armDailyDigest(runDigest, (timer, msUntil) => {
      digestTimer = timer
      logger.info({ nextRun: new Date(Date.now() + msUntil).toLocaleString('hu-HU') }, 'Napi naplo utemezve')
    })
  }
  scheduleDailyDigest()

  // Heartbeat -- 2026-06-02 architecture switch: the dedicated channel-less
  // `heartbeat` sub-agent now handles the hourly summary via the scheduled-
  // task runner. The legacy native scheduler (initHeartbeat) was the source
  // of the Marveen self-poll loop that caused channel-disconnect every fire
  // (see commit history #237/#250/#252/#253/#255 for the abandoned
  // isolation-chain attempt). We keep the native module imported so other
  // code paths that reference its exports still compile, but we do NOT
  // start its scheduler.
  // The heartbeat sub-agent is OFF by default. It auto-starts only when it
  // is explicitly opted in (HEARTBEAT_AGENT_ENABLED) AND this host owns the
  // respawn gate -- a fresh or upgrading install must not silently spawn a
  // sub-agent that reads the operator's calendar and DB, and a gated-off
  // machine (e.g. a dev box) must not fight the production host over the
  // channel.
  // Linux credentials-guard, once at boot before any agent starts (opt-in,
  // default OFF, no-op on macOS). Retires the rotating credentials.json so
  // even the systemd-managed main channels agent comes up on the stable
  // setup-token; startAgentProcess re-runs it per launch for self-healing.
  // Was previously nested inside the heartbeat-agent boot branch below, so on
  // any install with the heartbeat sub-agent disabled (the common case) this
  // never ran at boot at all (found 2026-07-13 while diagnosing recurring
  // dead-token incidents).
  renameSharedCredentialsIfSafe()

  // Fleet-token boot pass, DEFERRED and fire-and-forget: it live-probes a
  // credential (one real `claude -p` call, up to 60s) so it must never block
  // boot. Backfills store/.claude-oauth-token from a terminal-pasted
  // `claude setup-token` (which lands only in ~/.claude/.credentials.json and
  // silently disables per-agent isolation AND the rename guard -- 2026-07-15
  // bootcamp root gap), validates a never-verified existing fleet token, and
  // quarantines one the probe proves dead.
  setTimeout(() => {
    fleetTokenBootPass()
      .then((result) => logger.info({ result }, 'credentials-guard: fleet-token boot pass'))
      .catch((err) => logger.warn({ err }, 'credentials-guard: fleet-token boot pass failed'))
  }, 15_000)

  if (shouldBootHeartbeatAgent({ respawnEnabled: RESPAWN_ENABLED, agentEnabled: HEARTBEAT_AGENT_ENABLED })) {
    ensureHeartbeatAgent()
    logger.info({ agent: HEARTBEAT_AGENT_NAME }, 'Heartbeat agent scaffold ensured (channel-less, dashboard-hidden)')
    const heartbeatStart = await startAgentProcess(HEARTBEAT_AGENT_NAME)
    if (heartbeatStart.ok) {
      logger.info({ agent: HEARTBEAT_AGENT_NAME }, 'Heartbeat agent started')
    } else if (heartbeatStart.error === 'Agent is already running') {
      logger.info({ agent: HEARTBEAT_AGENT_NAME }, 'Heartbeat agent already running')
    } else {
      logger.warn({ error: heartbeatStart.error }, 'Heartbeat agent failed to start (legacy native heartbeat is NOT a fallback any more)')
    }
  } else {
    // Even with the feature off, keep the isolation sandbox out of the agent
    // list: agents/heartbeat-worker is a cwd, not an agent, and without the
    // sentinel the dashboard offers it as a startable agent (2026-08-25).
    ensureHeartbeatWorkerHidden()
    logger.info('Heartbeat agent boot-start skipped (set HEARTBEAT_AGENT_ENABLED=1 on the respawn host to enable)')
  }

  // Discord-only: ensure the operator-configured DISCORD_CHANNEL_ID is
  // in access.groups so the plugin's outbound `reply` tool can send to
  // server channels without a manual `/discord:access group add` step.
  // No-op for non-discord providers.
  ensureDiscordChannelGroup()

  // Telegram invite auto-approve monitor (one-click pairing).
  startInviteMonitor(MAIN_AGENT_ID, AGENTS_BASE_DIR)

  // Slack channel request watcher (audit.jsonl -> pending_channel_requests).
  startChannelRequestWatcher()

  // Store file audit watcher
  startStoreWatcher({ exclude: parseStoreWatchExclude(String(getEffectiveSettingValue('STORE_WATCH_EXCLUDE'))) })

  // ENVRELAXGATE1104 step 2: name the ignored .env security lines, and tell the owner (once per state change) when
  // config-overrides.json turns unreadable.
  startSettingsHealth()
  // NETTARGETENV1104: tell the owner once when a network target's host changed since the last boot.
  void noticeNetTargetDrift()

  // Web dashboard
  webServer = startWebServer(WEB_PORT)

  // MIOAGENTINSTALL1114 (plan 7.3, N16): the owner notices the cleanup above stored, now that the alert path is up.
  // A notice file is removed only after its send succeeded; a failed one waits for the next start.
  void flushPendingPackageNotices(notifyOwner).catch((err) => logger.warn({ err }, 'agent package owner notices were not sent'))

  logger.info(`Marveen fut! Dashboard: http://localhost:${WEB_PORT}`)
  logger.info('Telegram kommunikacio: Claude Code Channels kezeli')
}

main().catch((err) => {
  if (err instanceof DeferToPeerError) {
    logger.info({ peerPid: err.peerPid }, 'Peer dashboard already claimed the pidfile, exiting quietly')
    process.exit(0)
  }
  // Route through shutdown() so any partial init (heartbeat, digest
  // timers, decay interval) is drained before exit. shutdown() is
  // idempotent and no-ops if a signal handler already ran; in that case
  // we must NOT overwrite the exit code the handler already chose --
  // otherwise a clean SIGTERM plus a concurrent unrelated async rejection
  // would report crash when the operator expected 0.
  logger.error({ err }, 'Vegzetes hiba')
  if (!shuttingDown) exitCode = 1
  shutdown()
})
