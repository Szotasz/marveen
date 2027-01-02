// BGWAIT1222: background shells that only WAIT do not hold a restart.
//
// Measured 2026-12-22: twice in one morning an agent wrote the requested handoff
// and stopped, and its restart never came because a background shell was alive:
//   - bongeszo, handoff 09:50: one watcher script, `bash figyel.sh` around `sleep 45`;
//   - spirit-marketing, handoff 10:05: one file watcher and two jobs that were
//     still queued at the heavy-job gate.
// Five messages stood in the queue meanwhile. A running render or test still
// holds the restart up to its cap, and so does the first case: a script that
// sleeps cannot be told from a work loop between two steps, so the main agent is
// told about it when messages wait.

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  decideGuard,
  BACKGROUND_WAIT_REASON_MARKER,
  BACKGROUND_WORK_CAP_REASON_MARKER,
  DEFAULT_CONTEXT_GUARD,
  type GuardInputs,
  type GuardState,
} from '../context-guard.js'
import { backgroundShellsOnlyWait, type HeavyJobDeps, type ProcInfo } from '../web/heavy-job-owner.js'
import { planRestart } from '../web/heavy-job-hold.js'

const MIN = 60_000
const T0 = 1_790_000_000_000

// ---------------------------------------------------------------------------
// The process trees
// ---------------------------------------------------------------------------

const PANE = 100
const SNAP = '/bin/bash -c source /a/.claude-config/shell-snapshots/snapshot-bash-x.sh && eval'
type Tree = Record<number, [ppid: number, cmdline: string, state?: string]>
const BASE: Tree = {
  [PANE]: [1, '/home/u/.local/bin/claude --model x'],
  101: [PANE, '/usr/bin/node /opt/mcp/server.mjs'],
}
const WATCHER: Tree = { 200: [PANE, `${SNAP} 'bash figyel.sh'`], 201: [200, 'bash /a/figyel.sh'], 202: [201, 'inotifywait -q -e close_write /a/out'] }
// `for f in a b c; do render $f; sleep 150; done`, caught in its sleep
const WORK_LOOP: Tree = { 200: [PANE, `${SNAP} 'for f in a b c; do render $f; sleep 150; done'`], 201: [200, 'sleep 150'] }
const QUEUED: Tree = {
  300: [PANE, `${SNAP} 'nehez-feladat.sh -- m1'`], 301: [300, 'python3 /r/scripts/heavy-job-gate.py --label m1 -- m1'],
  310: [PANE, `${SNAP} 'nehez-feladat.sh -- m2'`], 311: [310, 'python3 /r/scripts/heavy-job-gate.py --label m2 -- m2'],
}
const RENDER: Tree = { 400: [PANE, `${SNAP} 'python render.py'`], 401: [400, 'python render.py'], 402: [401, 'ffmpeg -i x'] }

function deps(tree: Tree): HeavyJobDeps {
  return {
    readFile: () => null,
    listDir: (p) => (p === '/proc' ? [...Object.keys(tree), 'self', 'meminfo'] : []),
    proc: (pid): ProcInfo | null => {
      const t = tree[pid]
      return t ? { ppid: t[0], cmdline: t[1], state: t[2] ?? 'S', start: String(pid) } : null
    },
  }
}
const waits = (tree: Tree, expected: number, queued: number[] = []) =>
  backgroundShellsOnlyWait([PANE], expected, new Set(queued), deps({ ...BASE, ...tree }))
const shell = (...rest: Array<[number, string]>): Tree =>
  Object.fromEntries([[200, [PANE, `${SNAP} 'x'`]], ...rest.map(([ppid, cmd], i) => [201 + i, [ppid, cmd]])]) as Tree

describe('backgroundShellsOnlyWait', () => {
  it('a watcher script around inotifywait waits', () => {
    expect(waits(WATCHER, 1)).toBe(true)
  })

  it.each([
    ['a work loop', WORK_LOOP],
    ['a script around `sleep 45` (the bongeszo case)', shell([200, 'bash /a/figyel.sh'], [201, 'sleep 45'])],
    ['`timeout 600 sleep 5`', shell([200, 'timeout 600 sleep 5'], [201, 'sleep 5'])],
    ['a poller in Python', shell([200, 'python3 store/watch.py 10 20 240'])],
  ])('%s in its sleep is work', (_what, tree) => {
    expect(waits(tree, 1)).toBe(false)
  })

  it('the spirit-marketing case: a file watcher and two jobs queued at the gate', () => {
    expect(waits({ ...WATCHER, ...QUEUED }, 3, [301, 311])).toBe(true)
  })

  it('a gate whose job has started is work', () => {
    expect(waits({ ...WATCHER, ...QUEUED }, 3, [301])).toBe(false)
  })

  it('one working shell among waiting ones is work', () => {
    expect(waits({ ...WATCHER, ...RENDER }, 2)).toBe(false)
  })

  it('a job started next to a watcher in the same shell is work', () => {
    expect(waits(shell([200, 'inotifywait /a'], [200, 'python3 job.py']), 1)).toBe(false)
  })

  it('`tail -f log | grep x` and `timeout 600 tail -f log` wait; a plain `cat | grep` does not', () => {
    expect(waits(shell([200, 'tail -n0 -f /a/log'], [200, 'grep --line-buffered x']), 1)).toBe(true)
    expect(waits(shell([200, 'timeout 600 tail -f /a/log'], [201, 'tail -f /a/log']), 1)).toBe(true)
    expect(waits(shell([200, 'cat /a/big'], [200, 'grep x']), 1)).toBe(false)
  })

  it('scripts/wait-for.sh waits while it polls too; a script that only gets its path as an argument does not', () => {
    expect(waits(shell([200, 'bash /r/scripts/wait-for.sh approval ab12'], [201, 'curl -s http://x']), 1)).toBe(true)
    expect(waits(shell([200, 'bash /a/job.sh /r/scripts/wait-for.sh'], [201, 'curl -s http://x']), 1)).toBe(false)
  })

  it('a shell caught between two commands is work', () => {
    expect(waits(shell(), 1)).toBe(false)
    expect(waits(shell([200, 'bash /a/loop.sh']), 1)).toBe(false)
  })

  it('fewer shells found than the footer counts, or none expected: not known, so work', () => {
    expect(waits(WATCHER, 2)).toBe(false)
    expect(waits({}, 0)).toBe(false)
  })

  it("another agent's shells do not count", () => {
    expect(backgroundShellsOnlyWait([999], 1, new Set(), deps({ ...BASE, ...WATCHER, 999: [1, 'claude'] }))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Decision level
// ---------------------------------------------------------------------------

const CFG = { ...DEFAULT_CONTEXT_GUARD, enabled: true }
const awaiting: GuardState = {
  phase: 'await-handoff', handoffMtimeAtRequest: 100, deadlineMs: T0 + 20 * MIN,
  cooldownUntilMs: 0, saturatedStreak: 0, staleRefreshCount: 0, handoffStaleMinutes: null,
}
const inputs = (o: Partial<GuardInputs> = {}): GuardInputs => ({
  nowMs: T0, pct: null, running: true, paneIdle: true, paneBusy: false, paneBackgroundWork: true, backgroundWaitOnly: true,
  sessionReady: false, handoffMtime: 200, paneSaturated: false, dailyHandoffDue: false, periodicHandoffDue: false,
  taskCloseHandoffDue: false, contextTokens: null, idleMs: null, usageLimited: false, pendingResumeExpiresAtMs: null, ...o,
})

describe('decideGuard with waiting background shells', () => {
  it('restarts on the second consecutive check, and the reason says what it stopped', () => {
    const first = decideGuard(awaiting, inputs(), CFG)
    expect(first.action).toBe('none')
    const second = decideGuard(first.nextState, inputs({ nowMs: T0 + MIN }), CFG)
    expect(second.action).toBe('restart')
    expect(second.reason).toContain(BACKGROUND_WAIT_REASON_MARKER)
    expect(second.reason).not.toContain(BACKGROUND_WORK_CAP_REASON_MARKER)
  })

  it.each([
    ['work', { backgroundWaitOnly: false }],
    ['a busy turn', { paneIdle: false, paneBusy: true }],
  ])('%s in between starts the count over', (_what, between) => {
    let s = decideGuard(awaiting, inputs(), CFG).nextState
    s = decideGuard(s, inputs({ nowMs: T0 + MIN, ...between }), CFG).nextState
    expect(decideGuard(s, inputs({ nowMs: T0 + 2 * MIN }), CFG).action).toBe('none')
  })

  it('unknown (absent) is work: held as before', () => {
    let s = awaiting
    for (let i = 0; i < 5; i++) {
      const d = decideGuard(s, inputs({ nowMs: T0 + i * MIN, backgroundWaitOnly: undefined }), CFG)
      expect(d.action).toBe('none')
      s = d.nextState
    }
  })
})

describe('planRestart', () => {
  const job = (pid: number, state: 'running' | 'queued') => ({ pid, start: String(pid), label: `j${pid}`, state })
  it('queued jobs alone do not hold and raise no alert; a running one next to them does hold', () => {
    const queued = planRestart(null, [job(1, 'queued'), job(2, 'queued')], [PANE], T0, 45, () => true)
    expect(queued).toMatchObject({ hold: false, toAlert: [], capReached: false })
    expect(Object.keys(queued.episode!.jobs)).toHaveLength(2)
    expect(planRestart(null, [job(1, 'queued'), job(3, 'running')], [PANE], T0, 45, () => true).hold).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Through the real runner
// ---------------------------------------------------------------------------

const ROOT = mkdtempSync(join(homedir(), '.cgbgwait-test-'))
const HANDOFF = join(ROOT, 'agents', 'boni', 'HANDOFF.md')

vi.mock('../config.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), MAIN_AGENT_ID: 'marveen', PROJECT_ROOT: ROOT }))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))

const h = vi.hoisted(() => ({
  messages: [] as Array<{ tag?: string; content: string }>,
  shells: 0,
  footer: '',
  below: [] as string[],
  restartMs: 0,
  tree: {} as Record<number, [number, string, string?]>,
  jobs: [] as Array<{ pid: number; label: string; state: 'running' | 'queued'; start: string }>,
  restartedAt: [] as number[],
  pending: 0,
  ready: false,
  directives: [] as string[],
  captures: 0,
  sweeps: 0,
}))
const paneText = () =>
  ['  done.', '', '─'.repeat(40), '❯ ', '─'.repeat(40), h.footer || (h.shells ? `  ⏵⏵ don't ask on · ${h.shells} shells · ↓ to manage` : '  ⏵⏵ bypass permissions on (shift+tab to cycle)'), ...h.below].join('\n')

vi.mock('../web/heavy-job-owner.js', async (orig) => {
  const real = await orig<typeof import('../web/heavy-job-owner.js')>()
  return {
    ...real,
    sessionPanePids: () => [PANE],
    agentHeavyJobs: () => h.jobs,
    gateAlive: (pid: number) => h.jobs.some((j) => j.pid === pid),
    // The runner passes the live /proc; the direct tests above bring their own tree.
    backgroundShellsOnlyWait: (roots: number[], n: number, queued: Set<number>, d: HeavyJobDeps) =>
      real.backgroundShellsOnlyWait(roots, n, queued, d === real.liveHeavyJobDeps ? deps({ ...BASE, ...(h.tree as Tree) }) : d),
  }
})
vi.mock('../web/context-guard-store.js', async () => {
  const { normalizeContextGuardConfig } = await import('../context-guard.js')
  return { readContextGuardConfig: () => normalizeContextGuardConfig({ enabled: true, limitTokens: 200_000 }) }
})
vi.mock('../web/agent-process.js', () => ({
  withTmuxBatch: (fn: () => unknown) => fn(),
  agentRunState: () => 'running',
  agentSessionName: (n: string) => `agent-${n}`,
  restartAgentProcess: async () => {
    h.restartedAt.push(Date.now())
    h.jobs = []
    if (h.restartMs) await new Promise((r) => setTimeout(r, h.restartMs))
    return { ok: true }
  },
  capturePane: (s: string) => (s.startsWith('agent-') ? (h.captures++, paneText()) : null),
  isSessionReadyForPrompt: async () => h.ready,
  noteSaturationBannerUntrusted: () => {},
  clearSaturationBannerOverride: () => {},
  tmuxInvocationFor: (args: string[]) => ({ file: 'tmux', args }),
}))
vi.mock('../web/system-directive.js', () => ({
  sendSystemDirective: async (_n: string, _s: string, text: string) => { h.directives.push(text); return 'sent' },
}))
vi.mock('../web/channel-monitor.js', () => ({
  hardRestartMarveenChannels: () => ({ ok: true }), lastMainRespawnAt: () => null, MARVEEN_POST_RESPAWN_GRACE_MS: 0, markAgentRestartPending: () => {},
}))
vi.mock('../web/stuck-tool-call-watcher.js', () => ({ shouldDeferForRecentRespawn: () => false }))
vi.mock('../web/agent-config.js', () => ({
  listAgentNames: () => ['boni'],
  listAllAgentNames: () => { h.sweeps++; return ['boni'] },
  agentDir: (n: string) => join(ROOT, 'agents', n),
  readAgentModel: () => null,
  readAgentRemoteHost: () => null,
  readAgentEngineConfig: () => ({ engine: 'claude', codexConfigDir: null }),
  readAgentEngineConfigSafe: () => ({ engine: 'claude', codexConfigDir: null }),
  readAgentWorksourceChannel: () => true,
}))
vi.mock('../web/main-transcript-root.js', () => ({ configDirFor: () => undefined }))
vi.mock('../web/active-model.js', () => ({
  readContextTokensFromProjectDir: () => 180_000, // 90%: the act tier, below hard
  readActiveModelFromProjectDir: () => null,
  readTranscriptMtimeFromProjectDir: () => T0,
  readTranscriptTailFromProjectDir: () => null,
  readLastTurnActivityMs: () => null,
  readTranscriptSessionFromProjectDir: () => null,
  readLastCompactionFromProjectDir: () => null,
}))
vi.mock('../web/main-agent.js', () => ({ MAIN_CHANNELS_SESSION: 'marveen-channels' }))
vi.mock('../notify.js', () => ({ notifyChannel: async () => {} }))
vi.mock('../db.js', () => ({
  createAgentMessage: (_f: string, _t: string, content: string, tag?: string) => { h.messages.push({ tag, content }); return { id: 1 } },
  countRestartQueueState: () => ({ pending: h.pending, failed: 0 }),
  getPendingMessages: () => [],
}))

let timers: NodeJS.Timeout[] = []
const at = (min: number) => vi.advanceTimersByTimeAsync(T0 + min * MIN - Date.now())
const stallAlerts = () => h.messages.filter((m) => m.tag === 'context-guard handoff stall alert')
function writeHandoff(): void {
  writeFileSync(HANDOFF, '# handoff\n')
  utimesSync(HANDOFF, Date.now() / 1000, Date.now() / 1000)
}

it('every handoff request asks for the shells that only wait to be named and stopped, before the stop', async () => {
  const r = await import('../web/context-guard-runner.js')
  for (const text of [r.handoffPrompt(90, '/h'), r.idleFlushHandoffPrompt(1, 2, '/h'), r.dailyHandoffPrompt('04:00', '/h'),
    r.periodicHandoffPrompt(60, '/h'), r.taskCloseHandoffPrompt('/h'), r.staleRefreshHandoffPrompt(5, '/h')]) {
    expect(text).toContain(`${r.HANDOFF_SIZE_LIMIT}${r.STOP_WAITING_SHELLS}Utána ÁLLJ MEG`)
  }
})

describe('through the real runner', () => {
  beforeEach(async () => {
    rmSync(ROOT, { recursive: true, force: true })
    mkdirSync(join(ROOT, 'store'), { recursive: true })
    mkdirSync(join(ROOT, 'agents', 'boni'), { recursive: true })
    vi.useFakeTimers()
    vi.setSystemTime(new Date(T0))
    Object.assign(h, { messages: [], shells: 0, footer: '', below: [], restartMs: 0, tree: {}, jobs: [], restartedAt: [], pending: 0, ready: false, directives: [] })
    vi.resetModules()
    timers.push((await import('../web/context-guard-runner.js')).startContextGuardRunner())
    await at(5) // the act threshold: the handoff is requested
  })
  afterEach(() => {
    for (const t of timers) clearInterval(t)
    timers = []
    vi.clearAllTimers()
    vi.useRealTimers()
  })
  afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

  it('a file watcher: restarted within two minutes of the handoff', async () => {
    Object.assign(h, { shells: 1, tree: WATCHER })
    writeHandoff()
    await at(7)
    expect(h.restartedAt).toHaveLength(1)
    expect(h.restartedAt[0]! - (T0 + 5 * MIN)).toBeLessThanOrEqual(2 * MIN)
  })

  // The delivery loop looks at 9:55, the sweep at 10:00: both send the resume.
  it.each([
    ['the delivery loop', 7, 12],
    ['the sweep', 9.95, 10.05],
  ])('the spirit-marketing case: two queued gate jobs and a watcher; the fresh session is told what stopped (%s)', async (_by, readyAt, until) => {
    Object.assign(h, {
      shells: 3, tree: { ...WATCHER, ...QUEUED },
      jobs: [{ pid: 301, label: 'm1', state: 'queued', start: '301' }, { pid: 311, label: 'm2', state: 'queued', start: '311' }],
    })
    writeHandoff()
    await at(7)
    expect(h.restartedAt).toHaveLength(1)
    await at(readyAt)
    h.ready = true
    await at(until)
    const resumes = h.directives.filter((d) => d.includes('Friss kontextussal indultál'))
    expect(resumes).toHaveLength(1)
    expect(resumes[0]).toContain('HÁTTÉR-VÁRAKOZÁS')
    expect(resumes[0]).toContain('EL SEM INDULT: "m1", "m2"')
  })

  it.each([
    ['a work loop asleep at every check', { shells: 1, tree: WORK_LOOP }],
    ['a running sub-agent next to a watcher', {
      footer: '  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage', tree: WATCHER,
      below: ['', '  ⏺ main', '  ◯ general-purpose  Reviewing the first result fi… 17m 23s · ↓ 171.9k tokens'],
    }],
    ['a monitor that was not found next to a watcher', { footer: '  ⏵⏵ bypass permissions on · 1 shell, 1 monitor · ↓ to manage', tree: WATCHER }],
  ])('%s holds the restart', async (_what, state) => {
    Object.assign(h, state)
    writeHandoff()
    await at(30)
    expect(h.restartedAt).toHaveLength(0)
  })

  it('a sweep that falls due while a minute check restarts an agent runs right after it', async () => {
    await at(8.5)
    h.restartMs = 90_000
    writeHandoff()
    await at(10.4)
    expect(h.restartedAt).toHaveLength(1)
    const before = h.sweeps
    await at(10.6)
    expect(h.sweeps).toBe(before + 1)
  })

  it('no background work: restarted at the first check after the handoff', async () => {
    writeHandoff()
    await at(6)
    expect(h.restartedAt).toHaveLength(1)
  })

  it('no handoff yet: the agent is not checked between two sweeps', async () => {
    const before = h.captures
    await at(9)
    expect(h.captures).toBe(before)
    await at(10)
    expect(h.captures).toBeGreaterThan(before)
  })

  it('a running render still holds; the main agent is told once, and only when messages wait', async () => {
    Object.assign(h, { shells: 1, tree: RENDER })
    writeHandoff()
    await at(12)
    expect(stallAlerts()).toHaveLength(0)
    h.pending = 5
    await at(40)
    expect(h.restartedAt).toHaveLength(0)
    expect(stallAlerts()).toHaveLength(1)
    expect(stallAlerts()[0]!.content).toContain('5 üzenet')
  })

  it('messages waiting, but the handoff is under five minutes old: no alert', async () => {
    Object.assign(h, { shells: 1, tree: RENDER, pending: 5 })
    writeHandoff()
    await at(9)
    expect(stallAlerts()).toHaveLength(0)
    await at(10)
    expect(stallAlerts()).toHaveLength(1)
  })
})
