// QUOTADONE1231: a scheduled run whose turn ended on a plan quota error is not a finished run.
//
// Claude Code answers a prompt it has no quota for with a synthetic error row and goes idle, so the sweep read the run
// as done and a daily task was gone for the day. The rows below have the shape measured on the reference install
// (Claude Code 2.1.353): isApiErrorMessage true, error "rate_limit", apiErrorStatus 429; and, when Claude Code resumes
// the turn by itself after the reset, a meta user row with origin.kind "auto-continuation".
//
// The second half drives the real scheduler tick; tmux, the DB and the clock are fixtures, the transcript is a file.

import { allowTargetSessionsForTest } from './helpers/allow-target-sessions.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ScheduledTask } from '../web/scheduled-tasks-io.js'
import { runQuotaStateSince } from '../web/delivery-integrity.js'
import { projectsDirFor } from '../web/active-model.js'
import { agentDir } from '../web/agent-config.js'
import { paneTyped } from '../web/pane-text.js'

const line = (o: unknown) => JSON.stringify(o) + '\n'
const iso = (ms: number) => new Date(ms).toISOString()
const promptRow = (ms: number, text = 'SCHEDULED TASK NOTICE') => line({
  type: 'user', isSidechain: false, timestamp: iso(ms), promptSource: 'typed', origin: { kind: 'human' }, message: { role: 'user', content: text },
})
const quotaRow = (ms: number, over: object = {}) => line({
  type: 'assistant', isSidechain: false, timestamp: iso(ms), error: 'rate_limit', isApiErrorMessage: true, apiErrorStatus: 429,
  message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 6pm (Europe/Budapest)" }] }, ...over,
})
const replyRow = (ms: number) => line({
  type: 'assistant', isSidechain: false, timestamp: iso(ms), message: { model: 'claude-opus-5-6', role: 'assistant', content: [{ type: 'text', text: 'Kész.' }] },
})
const resumedRow = (ms: number) => line({
  type: 'user', isMeta: true, isSidechain: false, timestamp: iso(ms), promptSource: 'system', origin: { kind: 'auto-continuation' },
  message: { role: 'user', content: 'Your claude.ai usage limit has reset. Continue the task you were working on when the limit was reached.' },
})
const notificationRow = (ms: number) => line({
  type: 'user', isSidechain: false, timestamp: iso(ms), promptSource: 'system', origin: { kind: 'task-notification' }, message: { role: 'user', content: 'done' },
})

describe('runQuotaStateSince', () => {
  const T = Date.parse('2026-12-17T07:15:07.000Z')
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'quota-state-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
  const state = (...rows: string[]) => {
    writeFileSync(join(dir, 's.jsonl'), rows.join(''))
    return runQuotaStateSince([dir], T)
  }

  it('QS1 the quota error is the only reply -> refused', () => {
    expect(state(promptRow(T + 1), quotaRow(T + 2))).toBe('refused')
  })
  it('QS2 the run worked, then the quota ran out -> cut-off', () => {
    expect(state(promptRow(T + 1), replyRow(T + 2), quotaRow(T + 3))).toBe('cut-off')
  })
  it('QS3 a run that answered -> null', () => {
    expect(state(promptRow(T + 1), replyRow(T + 2))).toBeNull()
  })
  it('QS4 Claude Code resumed it and it answered -> null; resumed and refused again -> refused', () => {
    expect(state(promptRow(T + 1), quotaRow(T + 2), resumedRow(T + 3), replyRow(T + 4))).toBeNull()
    expect(state(promptRow(T + 1), quotaRow(T + 2), resumedRow(T + 3), quotaRow(T + 4))).toBe('refused')
  })
  it('QS5 a later reply that nobody resumed the run for answers another prompt -> still refused', () => {
    expect(state(promptRow(T + 1), quotaRow(T + 2), notificationRow(T + 3), replyRow(T + 4))).toBe('refused')
  })
  it('QS6 the next typed prompt ends the run, for better and for worse', () => {
    expect(state(promptRow(T + 1), quotaRow(T + 2), promptRow(T + 3), quotaRow(T + 4), resumedRow(T + 5), replyRow(T + 6))).toBe('refused')
    expect(state(promptRow(T + 1), replyRow(T + 2), promptRow(T + 3), quotaRow(T + 4))).toBeNull()
  })
  it('QS7 the tail of the turn before our prompt is not our work', () => {
    expect(state(replyRow(T + 1), promptRow(T + 2), quotaRow(T + 3))).toBe('refused')
  })
  it('QS8 timestamps decide, not the file order', () => {
    expect(state(quotaRow(T + 2), promptRow(T + 1))).toBe('refused')
  })
  it('QS9 another API error, a sub-agent row, a row from before the typing, a broken line, no directory -> null', () => {
    expect(state(promptRow(T + 1), quotaRow(T + 2, { error: 'authentication_failed' }))).toBeNull()
    expect(state(promptRow(T + 1), quotaRow(T + 2, { isSidechain: true }))).toBeNull()
    expect(state(quotaRow(T - 1), promptRow(T + 1))).toBeNull()
    expect(state(promptRow(T + 1), '{"type":"assistant", broken\n')).toBeNull()
    expect(runQuotaStateSince([join(dir, 'nope')], T)).toBeNull()
  })
})

// ---- the scheduler tick ---------------------------------------------------------------------------------------------

const AGENT = 'quotaagent'
const SESSION = 'quota-run-test-session'
const MINUTE = 60_000
const idlePane = (above: string) => [
  above, '', '────────────────────────────────────────', '❯ ', '────────────────────────────────────────',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
].join('\n')
const CLEAN = idlePane('● Nothing to drain.')
const KNOWN_BANNER = idlePane("  ⎿  You've hit your weekly limit · resets 6pm (Europe/Budapest)")
// A wording the pre-injection gate has no pattern for (measured in the transcripts): the gate lets every prompt through.
const UNKNOWN_BANNER = idlePane("  ⎿  You've hit your Fable limit · resets Sep 25 at 6pm (Europe/Budapest)")
const WALL = readFileSync(join(__dirname, 'fixtures/pane/quota-wall-usage-limit.txt'), 'utf-8')

type RetryRow = {
  id: number; task_name: string; agent_name: string; first_attempt: number; last_attempt: number
  attempt_count: number; last_reason: string | null; alert_sent_at: number | null; owner_alert_sent_at: number | null
}
const h = vi.hoisted(() => ({
  configRoot: '', pane: '' as string | null, tasks: [] as unknown[], rows: [] as unknown[], runId: 0,
  sentAt: [] as number[], prompts: [] as string[], closed: [] as Array<{ id: number; outcome: string }>,
  onceSettled: 0, onSend: (_prompt: string): void => {},
}))
const rows = () => h.rows as RetryRow[]

// The 08:00 of the daily task is a Budapest 08:00 on every host. The scheduler takes its zone from config.ts (.env, not process.env).
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()), APP_TZ: 'Europe/Budapest', SCHEDULER_TZ_CONFIGURED: 'Europe/Budapest',
}))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))
vi.mock('../web/atomic-write.js', () => ({ atomicWriteFileSync: vi.fn() }))
vi.mock('../web/schedule-registry.js', () => ({
  filterRegisteredTasks: <T,>(tasks: T[]) => tasks,
  backfillScheduledTaskRegistryOnce: () => ({ ran: false, registered: [] }),
  verifyScheduledTask: () => ({ ok: true }),
  describeVerdict: () => '',
}))
vi.mock('../web/schedule-registry-rewrite.js', () => ({ rewriteRegisteredTask: () => { h.onceSettled++; return true } }))
vi.mock('../db.js', () => ({
  createAgentMessage: vi.fn(),
  appendTaskRun: () => ++h.runId,
  setTaskRunDelivery: vi.fn(),
  markTaskRunCompleted: (id: number, outcome: string) => { h.closed.push({ id, outcome }); return true },
  markTaskRunFireError: vi.fn(),
  reconcileOpenTaskRuns: () => 0,
  listPendingTaskRetries: () => rows().map((r) => ({ ...r })),
  getPendingTaskRetry: (t: string, a: string) => rows().find((r) => r.task_name === t && r.agent_name === a),
  deletePendingTaskRetry: (t: string, a: string) => { h.rows = rows().filter((r) => !(r.task_name === t && r.agent_name === a)); return true },
  updatePendingTaskRetry: (t: string, a: string, now: number, reason: string) => {
    const row = rows().find((r) => r.task_name === t && r.agent_name === a)
    if (row) Object.assign(row, { last_attempt: now, attempt_count: row.attempt_count + 1, last_reason: reason })
    return row != null
  },
  insertPendingTaskRetryIfNew: (t: string, a: string, now: number, reason: string) => {
    if (rows().some((r) => r.task_name === t && r.agent_name === a)) return false
    h.rows.push({
      id: h.rows.length + 1, task_name: t, agent_name: a, first_attempt: now, last_attempt: now,
      attempt_count: 1, last_reason: reason, alert_sent_at: null, owner_alert_sent_at: null,
    })
    return true
  },
  markPendingTaskRetryAlert: () => false,
  markPendingTaskRetryOwnerAlert: () => false,
  clearPendingTaskRetryAlert: vi.fn(),
  markScheduledTaskKanbanWaiting: vi.fn(),
}))
// No alert of this suite may reach a real chat.
vi.mock('../channel-provider.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../channel-provider.js')>()
  return {
    ...real,
    readChannelToken: () => 'test-token',
    getProvider: (type: Parameters<typeof real.getProvider>[0]) => ({ ...real.getProvider(type), sendMessage: vi.fn(async () => {}), sendPhoto: vi.fn(async () => {}) }),
  }
})
vi.mock('../owner-chat.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../owner-chat.js')>()), resolveOwnerChatId: () => 'test-owner-chat',
}))
vi.mock('../web/scheduled-tasks-io.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/scheduled-tasks-io.js')>()),
  listScheduledTasks: () => h.tasks,
  readScheduledTask: (n: string) => (h.tasks as ScheduledTask[]).find((t) => t.name === n) ?? null,
  SCHEDULED_TASKS_DIR: '/tmp/marveen-quota-run-no-tasks-dir',
}))
vi.mock('../web/claude-plans.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/claude-plans.js')>()), resolveAgentConfigDirForRead: () => h.configRoot,
}))
vi.mock('../web/agent-process.js', () => ({
  withTmuxBatch: (fn: () => unknown) => fn(),
  clearFeedbackModalAndRecheck: async () => false,
  agentSessionName: (name: string) => `agent-${name}`,
  isAgentRunning: () => true,
  isSessionReadyForPrompt: async () => true,
  sendPromptToSession: async (_session: string, prompt: string) => {
    h.sentAt.push(Date.now())
    h.prompts.push(prompt)
    h.onSend(prompt)
    return 'sent'
  },
  startAgentProcess: async () => ({ ok: true }),
  sessionExistsOnHost: () => true,
  capturePane: () => h.pane,
  captureParkedInputView: () => null,
  readRemoteTranscriptMtime: () => null,
  sendEnterToSession: vi.fn(),
  clearStaleParkedInput: async () => false,
  resolveAgentProvider: () => 'telegram',
  saturationRefusesDispatch: () => false,
}))

// Hours of 15-second ticks run under the fake clock, hence the wider limit.
describe('the scheduler tick', { timeout: 30_000 }, () => {
  let transcript: string
  let runner: typeof import('../web/schedule-runner.js')
  let timer: ReturnType<typeof setInterval> | undefined

  const daily = (over: Partial<ScheduledTask> = {}): ScheduledTask => ({
    name: 'quota-daily', description: '', prompt: 'Do the thing.', schedule: '0 8 * * *', agent: AGENT, enabled: true, createdAt: 0,
    type: 'task', targetSession: SESSION, ...over,
  })
  /** What the session does with a typed prompt: the rows it writes and the screen it leaves behind. */
  const session = (pane: string, ...reply: Array<(ms: number) => string>) => (prompt: string): void => {
    const t = Date.now()
    appendFileSync(transcript, promptRow(t + 1, paneTyped(prompt)) + reply.map((r, i) => r(t + 2 + i)).join(''))
    h.pane = pane
  }
  const outcomes = () => h.closed.map((c) => c.outcome)
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

  beforeEach(async () => {
    h.configRoot = mkdtempSync(join(tmpdir(), 'quota-run-'))
    const projects = projectsDirFor(agentDir(AGENT), h.configRoot)
    mkdirSync(projects, { recursive: true })
    transcript = join(projects, 's.jsonl')
    writeFileSync(transcript, '')
    Object.assign(h, { pane: CLEAN, rows: [], runId: 0, sentAt: [], prompts: [], closed: [], onceSettled: 0 })
    vi.useFakeTimers()
    // 07:59:50 in Budapest: the second tick meets the 08:00 occurrence. In the past, so the transcript file is "modified since".
    vi.setSystemTime(new Date('2026-09-20T05:59:50.000Z'))
    vi.resetModules()
    runner = await import('../web/schedule-runner.js')
  })
  afterEach(() => {
    if (timer) clearInterval(timer)
    vi.useRealTimers()
    rmSync(h.configRoot, { recursive: true, force: true })
  })
  const start = (t: ScheduledTask) => { h.tasks = [t]; timer = runner.startScheduleRunner() }

  it('QR0 control: a daily run that answers closes as done and is not queued', async () => {
    h.onSend = session(CLEAN, replyRow)
    start(daily())
    await pass(MINUTE)
    expect(h.sentAt).toHaveLength(1)
    expect(outcomes()).toEqual(['done'])
    expect(rows()).toEqual([])
  })

  it('QR1 a daily run the quota refused closes as quota, waits in the queue, and runs once the quota is back', async () => {
    h.onSend = session(UNKNOWN_BANNER, quotaRow)
    start(daily())
    await pass(MINUTE)
    expect(outcomes()).toEqual(['quota'])
    expect(rows().map((r) => [r.task_name, r.last_reason])).toEqual([['quota-daily', 'quota']])
    h.onSend = session(CLEAN, replyRow)
    await pass(31 * MINUTE)
    expect(h.sentAt).toHaveLength(2)
    expect(outcomes()).toEqual(['quota', 'done'])
    expect(rows()).toEqual([])
    await pass(60 * MINUTE)
    expect(h.sentAt).toHaveLength(2)
  })

  it('QR2 a daily task let through as the probe of a limited session is not lost when the probe is refused', async () => {
    h.pane = KNOWN_BANNER
    h.onSend = session(KNOWN_BANNER, quotaRow)
    start(daily())
    await pass(MINUTE)
    expect(h.sentAt).toHaveLength(0)
    expect(rows().map((r) => r.last_reason)).toEqual(['usage-limited'])
    await pass(31 * MINUTE)
    expect(h.sentAt).toHaveLength(1)
    expect(outcomes()).toEqual(['quota'])
    expect(rows().map((r) => r.last_reason)).toEqual(['quota'])
    h.onSend = session(CLEAN, replyRow)
    await pass(32 * MINUTE)
    expect(outcomes()).toEqual(['quota', 'done'])
    expect(rows()).toEqual([])
  })

  it('QR3 the quota runs out during the daily run: recorded as quota, and the work is not started over', async () => {
    h.onSend = session(UNKNOWN_BANNER, replyRow, quotaRow)
    start(daily())
    await pass(3 * 60 * MINUTE)
    expect(outcomes()).toEqual(['quota'])
    expect(rows()).toEqual([])
    expect(h.sentAt).toHaveLength(1)
  })

  it('QR4 no retry storm: with a wording the gate does not know, an empty quota costs one prompt per half hour', async () => {
    h.onSend = session(UNKNOWN_BANNER, quotaRow)
    start(daily())
    await pass(6 * 60 * MINUTE)
    const gaps = h.sentAt.slice(1).map((t, i) => t - h.sentAt[i]!)
    expect(gaps.length).toBeGreaterThanOrEqual(10)
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(30 * MINUTE)
    expect(rows()).toHaveLength(1)
  })

  it('QR5 while Claude Code is going to continue the run by itself, it stays open past the tracking age and runs once', async () => {
    h.onSend = session(WALL, quotaRow)
    start(daily())
    await pass(7 * 60 * MINUTE)
    expect(h.closed).toEqual([])
    expect(rows()).toEqual([])
    appendFileSync(transcript, resumedRow(Date.now()) + replyRow(Date.now() + 1))
    h.pane = CLEAN
    await pass(2 * MINUTE)
    expect(outcomes()).toEqual(['done'])
    expect(rows()).toEqual([])
    expect(h.sentAt).toHaveLength(1)
  })

  it('QR6 the wall goes away and nothing resumes the run: queued after the grace window, not before', async () => {
    h.onSend = session(WALL, quotaRow)
    start(daily())
    await pass(10 * MINUTE)
    h.pane = CLEAN
    await pass(runner.SCHEDULE_TICK_MS)
    expect(h.closed).toEqual([])
    await pass(MINUTE)
    expect(outcomes()).toEqual(['quota'])
    expect(rows().map((r) => r.last_reason)).toEqual(['quota'])
    expect(h.sentAt).toHaveLength(1)
  })

  it('QR7 a skipIfBusy task is recorded, not queued; forceSend queues it all the same', async () => {
    h.onSend = session(UNKNOWN_BANNER, quotaRow)
    start(daily({ skipIfBusy: true }))
    await pass(MINUTE)
    expect(outcomes()).toEqual(['quota'])
    expect(rows()).toEqual([])
  })
  it('QR7b skipIfBusy with forceSend: queued', async () => {
    h.onSend = session(UNKNOWN_BANNER, quotaRow)
    start(daily({ skipIfBusy: true, forceSend: true }))
    await pass(MINUTE)
    expect(outcomes()).toEqual(['quota'])
    expect(rows()).toHaveLength(1)
  })

  it('QR8 a once task is switched off by the run that answered, not by the refused one', async () => {
    h.onSend = session(UNKNOWN_BANNER, quotaRow)
    start(daily({ once: true }))
    await pass(MINUTE)
    expect(outcomes()).toEqual(['quota'])
    expect(h.onceSettled).toBe(0)
    h.onSend = session(CLEAN, replyRow)
    await pass(31 * MINUTE)
    expect(outcomes()).toEqual(['quota', 'done'])
    expect(h.onceSettled).toBe(1)
  })

  it('QR9 a run-now during the wait is the delivery of the waiting row: no second run', async () => {
    h.onSend = session(UNKNOWN_BANNER, quotaRow)
    start(daily())
    await pass(MINUTE)
    expect(rows()).toHaveLength(1)
    h.onSend = session(CLEAN, replyRow)
    expect((await runner.runScheduledTaskNow('quota-daily')).result).toBe(`${AGENT}: fired`)
    expect(rows()).toEqual([])
    await pass(60 * MINUTE)
    expect(h.sentAt).toHaveLength(2)
    expect(outcomes()).toEqual(['quota', 'done'])
  })
})

describe('checkTaskQuotaState and quotaRetryHeld', () => {
  it('QC1 a run without typedAt (remote, worksource) is not read; a reader that throws gives null', async () => {
    const { checkTaskQuotaState } = await import('../web/schedule-runner.js')
    const base = { workingDir: '/opt/marveen', configDirs: ['/cfg/a'] as ReadonlyArray<string | undefined> }
    const read = vi.fn(() => 'refused' as const)
    expect(checkTaskQuotaState({ ...base, typedAt: undefined }, read)).toBeNull()
    expect(read).not.toHaveBeenCalled()
    expect(checkTaskQuotaState({ ...base, typedAt: 5 }, read)).toBe('refused')
    expect(read).toHaveBeenCalledWith([projectsDirFor('/opt/marveen', '/cfg/a')], 5)
    expect(checkTaskQuotaState({ ...base, typedAt: 5 }, () => { throw new Error('EACCES') })).toBeNull()
  })
  it('QC2 only a quota row is held, and only for the probe interval', async () => {
    const { quotaRetryHeld } = await import('../web/schedule-runner.js')
    expect(quotaRetryHeld({ last_reason: 'quota', last_attempt: 0 }, 30 * MINUTE - 1)).toBe(true)
    expect(quotaRetryHeld({ last_reason: 'quota', last_attempt: 0 }, 30 * MINUTE)).toBe(false)
    expect(quotaRetryHeld({ last_reason: 'busy', last_attempt: 0 }, 1)).toBe(false)
  })
})

// OWNEREXEC1109: the runner types only into fleet sessions, so the made-up one of these fixtures is listed.
allowTargetSessionsForTest([SESSION])
