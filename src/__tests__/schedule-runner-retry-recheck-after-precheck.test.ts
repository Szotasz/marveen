import { allowTargetSessionsForTest } from './helpers/allow-target-sessions.js'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ScheduledTask } from '../web/scheduled-tasks-io.js'
import { MAIN_AGENT_ID } from '../config.js'

// TESTFOLLOWUP1007G (a #1723 review finding): the pending-retry loop checks
// that the task exists and is enabled BEFORE `await retryPreCheck(...)`, and
// the pre-check runs off the event loop for up to its time limit. An operator
// who disables or deletes the task, or cancels the retry, while it runs used
// to be overruled: the retry fired anyway. The runner now reads both again
// after the await.
//
// What this measures, through the real tick: the pre-check is a fake child
// process whose run CHANGES the state before it closes -- the change happens
// exactly inside the await, the window the finding is about.
//   * task disabled during the pre-check -> no fire (the next tick drops the row);
//   * task deleted during the pre-check  -> no fire (the next tick drops the row);
//   * retry cancelled during the pre-check -> no fire, nothing re-created;
//   * control: nothing changes             -> the retry fires and drains.

const mockAppendTaskRun = vi.fn()
const mockDeletePendingRetry = vi.fn()
const mockUpdatePendingRetry = vi.fn(() => true)
const mockListPendingRetries = vi.fn(() => [] as unknown[])
const mockGetPendingRetry = vi.fn((..._a: unknown[]): unknown => ({ id: 1 }))
const mockSendPrompt = vi.fn(() => 'sent')
const mockListScheduledTasks = vi.fn(() => [] as ScheduledTask[])
// What the fake pre-check does while it "runs", before it closes.
let duringPreCheck: () => unknown = () => {}
// What happens while the runner looks whether the target is ready.
let duringProbe: () => unknown = () => {}
let paneText: string | null = null
let preCheckRuns = 0
let preCheckOutput: () => string = () => '2 actionable items'
let targetReady = true
let busySessions: string[] = []
let sessionAlive = true
let agentNames: string[] = []
let missingMcp: string[] = []
const mockInsertPendingRetry = vi.fn((..._a: unknown[]) => true)

// Scheduled-task registry: the runner fires only registry-matched tasks and the API routes register what
// they write. The registry gate is covered by schedule-source-registry.test.ts; here it is a passthrough.
vi.mock('../web/schedule-registry.js', () => ({
  filterRegisteredTasks: <T,>(tasks: T[]) => tasks,
  backfillScheduledTaskRegistryOnce: () => ({ ran: false, registered: [] }),
  verifyScheduledTask: () => ({ ok: true }),
  describeVerdict: () => '',
  registerScheduledTask: () => 'test-hash',
  unregisterScheduledTask: () => true,
}))

vi.mock('node:child_process', async (importOriginal) => {
  const { execFileFromSync } = await import('./helpers/exec-file-from-sync.js')
  const real = await importOriginal<typeof import('node:child_process')>()
  const mocked = {
    ...real,
    spawn: vi.fn(() => {
      preCheckRuns++
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void }
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = () => {}
      // Off the current call stack, but not on a timer: the fake clock does not hold it back.
      void Promise.resolve().then(async () => {
        await duringPreCheck()
        child.stdout.emit('data', Buffer.from(preCheckOutput() + '\n'))
        child.emit('close', 0)
      })
      return child
    }),
  }
  return { ...mocked, execFile: execFileFromSync(mocked.execFileSync) }
})

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: vi.fn(),
}))

vi.mock('../db.js', () => ({
  appendTaskRun: (...a: unknown[]) => mockAppendTaskRun(...a),
  listPendingTaskRetries: () => mockListPendingRetries(),
  getPendingTaskRetry: (...a: unknown[]) => mockGetPendingRetry(...a),
  deletePendingTaskRetry: (...a: unknown[]) => mockDeletePendingRetry(...a),
  updatePendingTaskRetry: mockUpdatePendingRetry,
  insertPendingTaskRetryIfNew: (...a: unknown[]) => mockInsertPendingRetry(...a),
  markPendingTaskRetryAlert: vi.fn(() => false),
  clearPendingTaskRetryAlert: vi.fn(),
  markScheduledTaskKanbanWaiting: vi.fn(),
  createAgentMessage: vi.fn(),
}))

vi.mock('../web/schedule-mcp-precheck.js', () => ({
  checkTaskMcpRequirements: () => ({ ok: missingMcp.length === 0, missing: missingMcp, unknown: [] }),
}))

// The runner's alert paths would resolve a REAL bot token; neutralize the sink.
vi.mock('../channel-provider.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../channel-provider.js')>()
  return {
    ...real,
    getProvider: (type: Parameters<typeof real.getProvider>[0]) => ({
      ...real.getProvider(type),
      sendMessage: vi.fn(async () => {}),
      sendPhoto: vi.fn(async () => {}),
    }),
  }
})

vi.mock('../web/scheduled-tasks-io.js', () => ({
  listScheduledTasks: () => mockListScheduledTasks(),
  readScheduledTask: (n: string) => (mockListScheduledTasks() as Array<{ name: string }>).find(t => t.name === n) ?? null,
  SCHEDULED_TASKS_DIR: '/tmp/marveen-retry-recheck-no-tasks-dir',
  SCHEDULED_TASK_INLINE_MAX_CHARS: 1_500,
  SCHEDULED_TASK_BODY_WARN_CHARS: 20_000,
  MAX_SCHEDULED_TASK_PROMPT_LEN: 50_000,
}))

vi.mock('../web/agent-process.js', () => ({
  withTmuxBatch: (fn: () => unknown) => fn(),
  clearFeedbackModalAndRecheck: () => false,
  agentSessionName: (name: string) => `agent-${name}`,
  isAgentRunning: () => true,
  isSessionReadyForPrompt: async (session: string) => { await duringProbe(); return targetReady && !busySessions.includes(session) },
  sendPromptToSession: (...a: unknown[]) => mockSendPrompt(...(a as [])),
  startAgentProcess: vi.fn(() => ({ ok: true })),
  sessionExistsOnHost: () => sessionAlive,
  capturePane: () => paneText,
  capturePaneAsync: async () => paneText,
  sendEnterToSession: vi.fn(),
  clearStaleParkedInput: vi.fn(() => false),
  resolveAgentProvider: () => 'telegram',
}))

vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => agentNames,
}))

// The pre-check needs a script that EXISTS (runPreCheckAsync checks before it
// spawns); its content never runs, the fake spawn above stands in for it.
const scriptDir = mkdtempSync(join(tmpdir(), 'retry-recheck-'))
const scriptPath = join(scriptDir, 'pre-check.sh')
writeFileSync(scriptPath, '#!/usr/bin/env bash\necho unused\n', { mode: 0o755 })
afterAll(() => rmSync(scriptDir, { recursive: true, force: true }))

const TASK: ScheduledTask = {
  name: 'retry-recheck-daily',
  description: 'retry-recheck fixture',
  prompt: 'Do the thing.',
  schedule: '0 8 * * *',
  agent: 'retryagent',
  enabled: true,
  createdAt: 0,
  type: 'task',
  targetSession: 'retry-test-session',
  preCheck: scriptPath,
}

const ROW = {
  task_name: TASK.name,
  agent_name: 'retryagent',
  first_attempt: Date.now() - 5 * 60000,
  last_attempt: Date.now() - 60000,
  attempt_count: 5,
  last_reason: 'busy',
  alerted_at: null,
}

const RULE = `  ${'─'.repeat(40)}`
const IDLE_PANE = ['  Previous turn output.', '', RULE, '  ❯', RULE, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')
const BUSY_PANE = IDLE_PANE.replace('(shift+tab to cycle)', '(shift+tab to cycle) · esc to interrupt')
const LIMITED_PANE = IDLE_PANE.replace('Previous turn output.', "⎿  You're out of extra usage · resets 6am (Europe/Budapest)")
// Separators from column 0, as in a real capture: only then is the text in the box read as parked ('typing').
const PARKED_PANE = IDLE_PANE.replaceAll(RULE, RULE.trim()).replace('❯', `❯ [Utemezett feladat: ${TASK.name}] Do the thing.`)
const TRUST_PANE = ['│ Do you trust the files in this folder? │', '│ ❯ 1. Yes, proceed │', '│   2. No, exit │', '   Enter to confirm · Esc to exit'].join('\n')

async function runOneTick() {
  vi.resetModules()
  const { startScheduleRunner, resetPreCheckAnswersForTests } = await import('../web/schedule-runner.js')
  resetPreCheckAnswersForTests()
  const stop = startScheduleRunner()
  await vi.advanceTimersByTimeAsync(61_000)
  clearInterval(stop)
}

function fired(): boolean {
  return mockSendPrompt.mock.calls.length > 0
}

describe('schedule runner: a pending retry re-reads the task and the row after its pre-check', () => {
  beforeEach(() => {
    vi.stubEnv('SCHEDULER_TZ', 'Europe/Budapest')
    vi.clearAllMocks()
    mockSendPrompt.mockImplementation(() => 'sent')
    vi.useFakeTimers()
    // A quiet moment (no cron occurrence for the fixture): only the retry loop acts.
    vi.setSystemTime(new Date('2026-07-31T10:30:00.000Z'))
    preCheckRuns = 0
    duringPreCheck = () => {}
    duringProbe = () => {}
    paneText = null
    preCheckOutput = () => '2 actionable items'
    targetReady = true
    busySessions = []
    sessionAlive = true
    agentNames = []
    missingMcp = []
    mockListScheduledTasks.mockReturnValue([TASK])
    mockListPendingRetries.mockReturnValue([{ ...ROW }])
    mockGetPendingRetry.mockReturnValue({ id: 1 })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('control: nothing changes during the pre-check -> the retry fires and drains', async () => {
    await runOneTick()
    expect(preCheckRuns).toBeGreaterThan(0)
    expect(fired()).toBe(true)
    expect(mockDeletePendingRetry).toHaveBeenCalledWith(TASK.name, 'retryagent')
  })

  it('the task is disabled during the pre-check -> no fire, and the row is dropped by a later tick', async () => {
    duringPreCheck = () => { mockListScheduledTasks.mockReturnValue([{ ...TASK, enabled: false }]) }
    await runOneTick()
    expect(preCheckRuns).toBeGreaterThan(0)
    expect(fired()).toBe(false)
    expect(mockDeletePendingRetry).toHaveBeenCalledWith(TASK.name, 'retryagent')
  })

  it('the task is deleted during the pre-check -> no fire, and the row is dropped by a later tick', async () => {
    duringPreCheck = () => { mockListScheduledTasks.mockReturnValue([]) }
    await runOneTick()
    expect(preCheckRuns).toBeGreaterThan(0)
    expect(fired()).toBe(false)
    expect(mockDeletePendingRetry).toHaveBeenCalledWith(TASK.name, 'retryagent')
  })

  // SCHEDRECHECK1007: the fire uses the definition read AFTER the await.
  it('the prompt is edited during the pre-check -> the EDITED prompt goes out', async () => {
    duringPreCheck = () => { mockListScheduledTasks.mockReturnValue([{ ...TASK, prompt: 'Do the EDITED thing.' }]) }
    await runOneTick()
    expect(preCheckRuns).toBeGreaterThan(0)
    const prompts = mockSendPrompt.mock.calls.map(c => String((c as unknown[])[1]))
    expect(prompts.length).toBeGreaterThan(0)
    for (const p of prompts) {
      expect(p).toContain('Do the EDITED thing.')
      expect(p).not.toContain('Do the thing.')
    }
  })

  // SCHEDRECHECK1007: an earlier row's fire is an await too. A second retry, of
  // a task WITHOUT a pre-check, whose task is disabled while the first one
  // fires, must not fire from the tick's snapshot.
  it('a task without a pre-check, disabled while an earlier retry fires -> it does not fire', async () => {
    const PLAIN: ScheduledTask = { ...TASK, name: 'retry-recheck-plain', preCheck: undefined, targetSession: 'plain-session' }
    mockListScheduledTasks.mockReturnValue([TASK, PLAIN])
    mockListPendingRetries.mockReturnValue([{ ...ROW }, { ...ROW, task_name: PLAIN.name }])
    mockSendPrompt.mockImplementation(((...a: unknown[]) => {
      if (a[0] === 'retry-test-session') mockListScheduledTasks.mockReturnValue([TASK, { ...PLAIN, enabled: false }])
      return 'sent'
    }) as never)
    await runOneTick()
    const sessions = mockSendPrompt.mock.calls.map(c => (c as unknown[])[0])
    expect(sessions).toContain('retry-test-session')
    expect(sessions).not.toContain('plain-session')
  })

  it('the retry is cancelled during the pre-check -> no fire, and the row is not touched again', async () => {
    duringPreCheck = () => { mockGetPendingRetry.mockReturnValue(undefined) }
    await runOneTick()
    expect(preCheckRuns).toBeGreaterThan(0)
    expect(fired()).toBe(false)
    expect(mockUpdatePendingRetry).not.toHaveBeenCalled()
  })

  // PRECHECKONCE1223: the pre-check marks its finding as reported, so only its first run names it. The 08:00 round
  // finds the target busy; the finding goes out when the target is free, also after the 09:00 occurrence passed.
  it.each([['before', 5], ['after', 65]])('a pre-check that reports a finding once: a busy target still gets it, %s the next occurrence', async (_name, minutes) => {
    mockListScheduledTasks.mockReturnValue([{ ...TASK, schedule: '0 * * * *' }])
    mockListPendingRetries.mockReturnValue([])
    mockInsertPendingRetry.mockImplementation(() => { mockListPendingRetries.mockReturnValue([{ ...ROW }]); return true })
    mockDeletePendingRetry.mockImplementation(() => { mockListPendingRetries.mockReturnValue([]) })
    preCheckOutput = () => (preCheckRuns === 1 ? 'finding 42' : 'SKIP')
    targetReady = false
    vi.setSystemTime(new Date('2026-07-31T05:59:30.000Z'))
    vi.resetModules()
    const { startScheduleRunner } = await import('../web/schedule-runner.js')
    const stop = startScheduleRunner()
    await vi.advanceTimersByTimeAsync(minutes * 60_000)
    expect(preCheckRuns).toBe(1)
    expect(fired()).toBe(false)
    targetReady = true
    await vi.advanceTimersByTimeAsync(61_000)
    clearInterval(stop)
    expect(mockSendPrompt.mock.calls.map((c) => String((c as unknown[])[1])).join()).toContain('finding 42')
  })

  // The runner at 07:59:30 with an hourly task, over a retry table that keeps its rows.
  async function startHourly(over: Partial<ScheduledTask> = {}) {
    mockListScheduledTasks.mockReturnValue([{ ...TASK, schedule: '0 * * * *', ...over }])
    let rows: Array<typeof ROW> = []
    const isRow = (t: unknown, a: unknown) => (r: typeof ROW) => r.task_name === t && r.agent_name === a
    mockListPendingRetries.mockImplementation(() => [...rows])
    mockGetPendingRetry.mockImplementation((t, a) => rows.find(isRow(t, a)))
    mockInsertPendingRetry.mockImplementation((t, a, at, reason) => {
      if (rows.some(isRow(t, a))) return false
      rows.push({ ...ROW, agent_name: String(a), first_attempt: Number(at), last_attempt: Number(at), last_reason: String(reason) })
      return true
    })
    mockDeletePendingRetry.mockImplementation((t, a) => { rows = rows.filter((r) => !isRow(t, a)(r)) })
    preCheckOutput = () => `finding ${preCheckRuns}`
    vi.setSystemTime(new Date('2026-07-31T05:59:30.000Z'))
    vi.resetModules()
    const runner = await import('../web/schedule-runner.js')
    return { runner, timer: runner.startScheduleRunner() }
  }
  const sent = (session: string) => mockSendPrompt.mock.calls
    .filter((c) => (c as unknown[])[0] === session)
    .map((c) => /finding \d+/.exec(String((c as unknown[])[1]))?.[0] ?? 'no finding')

  // A run-now asks for the task itself: the finding of the round before it was already delivered.
  it('a run-now that finds its target busy right after a round does not repeat the finding of that round', async () => {
    const { runner, timer } = await startHourly()
    await vi.advanceTimersByTimeAsync(45_000)
    expect(sent('retry-test-session')).toEqual(['finding 1'])
    targetReady = false
    expect((await runner.runScheduledTaskNow(TASK.name)).result).toBe('retryagent: busy')
    targetReady = true
    await vi.advanceTimersByTimeAsync(61_000)
    clearInterval(timer)
    expect(sent('retry-test-session')).toEqual(['finding 1', 'no finding'])
    expect(preCheckRuns).toBe(1)
  })

  it('a run-now whose session dies after the send is retried without the finding of an earlier round', async () => {
    const { runner, timer } = await startHourly()
    await vi.advanceTimersByTimeAsync(30_000)
    paneText = BUSY_PANE
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    paneText = null
    expect((await runner.runScheduledTaskNow(TASK.name)).result).toBe('retryagent: fired')
    sessionAlive = false
    await vi.advanceTimersByTimeAsync(3_000)
    expect(mockInsertPendingRetry).toHaveBeenCalledWith(TASK.name, 'retryagent', expect.any(Number), 'session-gone')
    sessionAlive = true
    await vi.advanceTimersByTimeAsync(61_000)
    clearInterval(timer)
    expect(sent('retry-test-session')).toEqual(['finding 1', 'no finding', 'no finding'])
  })

  it('a run-now does not take the finding from a target that waits with one', async () => {
    targetReady = false
    const { runner, timer } = await startHourly()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect((await runner.runScheduledTaskNow(TASK.name)).result).toBe('retryagent: busy')
    targetReady = true
    await vi.advanceTimersByTimeAsync(61_000)
    clearInterval(timer)
    expect(sent('retry-test-session')).toEqual(['finding 1'])
  })

  // The operator's cancel (the retry API) deletes the row and nothing else: the runner still remembers its finding.
  it('the finding of a row the operator cancelled does not come back with the next row', async () => {
    targetReady = false
    const { runner, timer } = await startHourly()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    mockDeletePendingRetry(TASK.name, 'retryagent')
    expect((await runner.runScheduledTaskNow(TASK.name)).result).toBe('retryagent: busy')
    targetReady = true
    await vi.advanceTimersByTimeAsync(61_000)
    clearInterval(timer)
    expect(sent('retry-test-session')).toEqual(['no finding'])
  })

  // A run-now is not held back by the tick guard: its row may be queued in the middle of a round.
  it('a run-now queued while the round runs its pre-check: the round delivers its finding once, the run-now goes out without it', async () => {
    const { runner, timer } = await startHourly()
    duringPreCheck = async () => {
      targetReady = false
      await runner.runScheduledTaskNow(TASK.name)
      targetReady = true
    }
    await vi.advanceTimersByTimeAsync(3 * 60_000)
    clearInterval(timer)
    expect(sent('retry-test-session')).toEqual(['finding 1', 'no finding'])
  })

  it.each([[false], [true]])('a run-now queued while the round finds its target busy: the row takes the finding of the round (skipIfBusy: %s)', async (skipIfBusy) => {
    const { runner, timer } = await startHourly({ skipIfBusy })
    duringPreCheck = async () => { targetReady = false }
    let queued = false
    duringProbe = async () => {
      if (queued || preCheckRuns === 0) return
      queued = true
      await runner.runScheduledTaskNow(TASK.name)
    }
    await vi.advanceTimersByTimeAsync(60_000)
    targetReady = true
    await vi.advanceTimersByTimeAsync(61_000)
    clearInterval(timer)
    expect(queued).toBe(true)
    expect(sent('retry-test-session')).toEqual(['finding 1'])
  })

  it('a run-now right after a round whose session never starts a turn: the finding goes out again', async () => {
    const { runner, timer } = await startHourly()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sent('retry-test-session')).toEqual(['finding 1'])
    await runner.runScheduledTaskNow(TASK.name)
    paneText = IDLE_PANE
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    clearInterval(timer)
    expect(sent('retry-test-session').slice(1)).toContain('finding 1')
  })

  it('a run-now that replaces a round whose turn has started does not repeat its finding when it is lost', async () => {
    const { runner, timer } = await startHourly()
    await vi.advanceTimersByTimeAsync(30_000)
    paneText = BUSY_PANE
    await vi.advanceTimersByTimeAsync(15_000)
    // The turn ends, and the run-now arrives before a tick has seen the pane idle.
    paneText = IDLE_PANE
    await runner.runScheduledTaskNow(TASK.name)
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    clearInterval(timer)
    expect(mockInsertPendingRetry).toHaveBeenCalledWith(TASK.name, 'retryagent', expect.any(Number), 'lost-injection')
    expect(sent('retry-test-session')).toEqual(['finding 1', 'no finding', 'no finding'])
  })

  // The round's own resubmit chain, not the replaced entry: the run-now finds the target busy and sends nothing.
  it('the session of a round dies after the send while a run-now waits: the waiting row takes the finding of the round', async () => {
    const { runner, timer } = await startHourly()
    await vi.advanceTimersByTimeAsync(30_000)
    targetReady = false
    expect((await runner.runScheduledTaskNow(TASK.name)).result).toBe('retryagent: busy')
    sessionAlive = false
    await vi.advanceTimersByTimeAsync(3_000)
    expect(mockInsertPendingRetry.mock.calls.map((c) => c[3])).toEqual(['busy', 'session-gone'])
    sessionAlive = targetReady = true
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    clearInterval(timer)
    expect(sent('retry-test-session')).toEqual(['finding 1', 'finding 1'])
  })

  it('the session dies after a run-now that replaced a round without a turn: the retry carries the finding of that round', async () => {
    const { runner, timer } = await startHourly()
    // Past the resubmit chain of the round, which would queue the finding itself.
    await vi.advanceTimersByTimeAsync(45_000)
    expect((await runner.runScheduledTaskNow(TASK.name)).result).toBe('retryagent: fired')
    sessionAlive = false
    await vi.advanceTimersByTimeAsync(3_000)
    sessionAlive = true
    await vi.advanceTimersByTimeAsync(61_000)
    clearInterval(timer)
    expect(sent('retry-test-session')).toEqual(['finding 1', 'no finding', 'finding 1'])
  })

  // The finding went out with a prompt that never ran: both exits of the resubmit chain that give up queue it again.
  it.each<[string, () => unknown]>([
    ['giveup', () => { paneText = PARKED_PANE }],
    ['lane-busy', async () => {
      const { withSessionSendLock } = await import('../web/session-send-lock.js')
      void withSessionSendLock('retry-test-session', null, 'deliver', () => new Promise(() => {}))
    }],
  ])('a round whose prompt is given up as %s: the finding goes out again', async (reason, jam) => {
    const { timer } = await startHourly()
    await jam()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sent('retry-test-session')).toEqual(['finding 1'])
    targetReady = false
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(mockInsertPendingRetry.mock.calls.map((c) => c[3])).toEqual([reason])
    targetReady = true
    paneText = null
    await vi.advanceTimersByTimeAsync(20_000)
    clearInterval(timer)
    expect(sent('retry-test-session')).toEqual(['finding 1', 'finding 1'])
  })

  // Every other reason that makes a round queue a row keeps the finding too.
  it.each<[string, Partial<ScheduledTask>, () => unknown]>([
    ['starting', {}, () => { sessionAlive = false }],
    ['mcp-missing:a-server', { requires: { mcp_servers: ['a-server'] } }, () => { missingMcp = ['a-server'] }],
    ['respawning', { agent: MAIN_AGENT_ID, targetSession: undefined }, async () => { (await import('../web/main-respawn-hold.js')).beginMainRespawn() }],
    ['usage-limited', {}, () => { paneText = LIMITED_PANE }],
    ['first-run', {}, () => { targetReady = false; paneText = TRUST_PANE }],
  ])('a round queued as %s: the row goes out with the finding', async (reason, over, block) => {
    const { timer } = await startHourly(over)
    await block()
    await vi.advanceTimersByTimeAsync(45_000)
    expect(mockInsertPendingRetry).toHaveBeenCalledWith(TASK.name, over.agent ?? 'retryagent', expect.any(Number), reason)
    expect(mockSendPrompt).not.toHaveBeenCalled()
    sessionAlive = targetReady = true
    missingMcp = []
    paneText = null
    await vi.advanceTimersByTimeAsync(61_000)
    clearInterval(timer)
    expect(mockSendPrompt).toHaveBeenCalledTimes(1)
    expect(String((mockSendPrompt.mock.calls[0] as unknown[])[1])).toContain('finding 1')
    expect(preCheckRuns).toBe(1)
  })

  it.each([['finding 1', 'finding 2'], ['finding 11', 'finding 1']])('a row that waits with "%s" takes over "%s" of a second round that could not deliver it either', async (first, second) => {
    targetReady = false
    const { timer } = await startHourly()
    preCheckOutput = () => (preCheckRuns === 1 ? first : second)
    await vi.advanceTimersByTimeAsync(59 * 60_000)
    // As if the row was queued after the 09:00 tick had read the table.
    const list = mockListPendingRetries.getMockImplementation()!
    mockListPendingRetries.mockImplementation(() => [])
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    mockListPendingRetries.mockImplementation(list)
    targetReady = true
    await vi.advanceTimersByTimeAsync(61_000)
    clearInterval(timer)
    expect(mockSendPrompt).toHaveBeenCalledTimes(1)
    expect(String((mockSendPrompt.mock.calls[0] as unknown[])[1])).toContain(`${first}\n${second}`)
  })

  // Several targets, one of them busy through two rounds: the free one gets both, the busy one what it waits with.
  it.each([['finds something new', 'finding 2', ['finding 1', 'finding 2']], ['finds nothing', 'SKIP', ['finding 1']]])(
    'a target that waits keeps its finding when the next round %s', async (_name, second, freeGets) => {
      agentNames = ['a1', 'a2']
      busySessions = ['agent-a2']
      const { timer } = await startHourly({ agent: 'all', targetSession: undefined })
      preCheckOutput = () => (preCheckRuns === 1 ? 'finding 1' : second)
      await vi.advanceTimersByTimeAsync(65 * 60_000)
      expect(preCheckRuns).toBe(2)
      expect(sent('agent-a1')).toEqual(freeGets)
      expect(sent('agent-a2')).toEqual([])
      busySessions = []
      await vi.advanceTimersByTimeAsync(61_000)
      clearInterval(timer)
      expect(sent('agent-a2')).toEqual(['finding 1'])
    })
})

// OWNEREXEC1109: these fixtures route by made-up session names; the runner types only into fleet sessions, so exactly these are listed (helpers/allow-target-sessions.ts).
allowTargetSessionsForTest(['plain-session', 'retry-test-session'])
