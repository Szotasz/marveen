import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const h = vi.hoisted(() => ({
  root: '', engine: 'codex', runAs: null as string | null, children: false as boolean | null, leader: 'lead',
  env: {} as Record<string, string>, files: [] as Array<{ path: string; mtimeMs: number }>,
  messages: new Map<number, { to_agent: string; from_agent: string; content: string; status: string }>(),
  notifications: [] as unknown[][], onCapture: () => {}, beforeRead: async () => {},
}))
vi.mock('../config.js', () => ({ MAIN_AGENT_ID: 'lead', PROJECT_ROOT: '/synthetic-main' }))
vi.mock('../env.js', () => ({ readEnvFile: () => h.env }))
vi.mock('../db.js', () => ({ getAgentMessage: (id: number) => h.messages.get(id), createAgentMessage: (...args: unknown[]) => h.notifications.push(args) }))
vi.mock('../pane-state.js', () => ({ detectPaneState: () => 'idle', paneTurnInFlight: () => false }))
vi.mock('../web/agent-config.js', () => ({ agentDir: (name: string) => join(h.root, name), readAgentEngineConfigSafe: () => ({ engine: h.engine }), readAgentRunAsUser: () => h.runAs }))
vi.mock('../web/agent-process.js', () => ({ agentSessionName: (name: string) => `agent-${name}`, capturePaneAsync: async () => { h.onCapture(); return "PANE_FIXTURE\nThis content can't be shown" } }))
vi.mock('../web/main-agent.js', () => ({ MAIN_CHANNELS_SESSION: 'main-session' }))
vi.mock('../web/main-transcript-root.js', () => ({ configDirFor: () => undefined }))
vi.mock('../web/active-model.js', () => ({ projectsDirFor: () => h.root }))
vi.mock('../web/codex-transcript-root.js', () => ({ codexSessionDirsFor: async () => ['synthetic'], codexRolloutFiles: async () => { await h.beforeRead(); return h.files } }))
vi.mock('../web/context-restart-gate-runner.js', () => ({ gatherGateInputs: () => ({ inputs: { hasChildProcesses: h.children } }) }))
vi.mock('../web/agent-team.js', () => ({ readAgentTeam: () => ({ reportsTo: h.leader }) }))

import { deliveryProgressRuntimeDeps as deps, resetDeliveryProgressRuntime, scheduleDeliveryProgressCheck } from '../web/delivery-progress-runtime.js'
import { checkDeliveryProgress, type DeliveryProgressEvidence } from '../web/delivery-progress-watch.js'

const NOW = 1_700_000_000_000
const req = () => ({ agent: 'alpha', msgId: 42, sentAtMs: NOW - 300_000, local: true })
const config = { graceMs: 300_000, cooldownMs: 1_800_000, pollMs: 60_000, maxAgeMs: 86_400_000, maxAgents: 128, maxMessages: 32 }
const delivery = { toAgent: 'alpha', msgIds: [42], sentAtMs: NOW, host: null }
const unknown: DeliveryProgressEvidence = { pending: null, ownAlert: false, progress: 'unknown', lastTurnActivityMs: null }
const waiting: DeliveryProgressEvidence = { pending: true, ownAlert: false, progress: 'waiting', lastTurnActivityMs: null }
// Only the exact string "1" opts in; everything else, including unset, is disabled.
const DISABLED = [undefined, '', '0', 'true', 'yes', '01'] as const
// The alert is the four metadata fields followed by one constant sentence.
const TAIL = ' This is a diagnostic only: no session or message state was changed. Inspect the recipient transcript and the current session. This is not a request to restart or retry anything.'
const REFUSAL_SENTENCE = 'The idle recipient pane shows a refusal banner.'
const refusalAlert = (age: number) =>
  `[DELIVERY-PROGRESS] agent=alpha msgId=42 reason=pane-refusal age=${age} ${REFUSAL_SENTENCE}${TAIL}`
beforeEach(async () => {
  vi.useFakeTimers(); vi.setSystemTime(NOW)
  h.root = await mkdtemp(join(tmpdir(), 'delivery-runtime-'))
  h.engine = 'codex'; h.runAs = null; h.children = false; h.leader = 'lead'
  // Existing observations opt in explicitly; disabled cases remove or replace this value.
  h.env = { DELIVERY_PROGRESS_GUARD_ENABLED: '1' }
  h.files = []; h.notifications = []; h.onCapture = () => {}; h.beforeRead = async () => {}
  h.messages.clear(); h.messages.set(42, { to_agent: 'alpha', from_agent: 'sender', content: 'PRIVATE_FIXTURE', status: 'delivered' })
})
afterEach(async () => {
  resetDeliveryProgressRuntime(); vi.restoreAllMocks(); vi.useRealTimers()
  await rm(h.root, { recursive: true, force: true })
})
async function session(name: string, agent: string, response = false) {
  const path = join(h.root, name)
  const rows: unknown[] = [
    { type: 'session_meta', payload: { cwd: join(h.root, agent) } },
    { type: 'response_item', timestamp: new Date(req().sentAtMs).toISOString(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '[msg_id:42]' }] } },
  ]
  if (response) rows.push({ type: 'response_item', timestamp: new Date(NOW).toISOString(), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'processed' }] } })
  await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  h.files.push({ path, mtimeMs: NOW })
}
it('binds a shared session root to the recipient before accepting progress', async () => {
  await session('foreign.jsonl', 'other', true); await session('own.jsonl', 'alpha')
  expect(await deps.read(req())).toEqual({ pending: true, ownAlert: false, progress: 'waiting', lastTurnActivityMs: null })
})
it('connects actual pending evidence and refusal diagnosis only to the leader', async () => {
  await session('own.jsonl', 'alpha')
  const result = await checkDeliveryProgress(req(), deps, config, null)
  expect(result.outcome).toBe('alerted'); expect(h.notifications).toHaveLength(1)
  expect(h.notifications[0].slice(0, 2)).toEqual(['system', 'lead'])
  expect(h.notifications[0][2]).toContain('reason=pane-refusal')
  // The whole alert: four metadata fields, then one constant human sentence.
  expect(h.notifications[0]).toEqual(['system', 'lead', refusalAlert(300)])
  expect(JSON.stringify(h.notifications)).not.toMatch(/PRIVATE_FIXTURE|PANE_FIXTURE/)
  expect(h.notifications[0][2]).toContain('This is not a request to restart or retry anything.')
})
it('rejects wrong recipients and prevents recursively watching its own alerts', async () => {
  h.messages.get(42)!.to_agent = 'other'; expect((await deps.read(req())).pending).toBe(false)
  Object.assign(h.messages.get(42)!, { to_agent: 'alpha', from_agent: 'system', content: '[DELIVERY-PROGRESS] diagnostic' })
  expect((await deps.read(req())).ownAlert).toBe(true)
})
it('does not send after the message closes during pane observation', async () => {
  await session('own.jsonl', 'alpha')
  h.onCapture = () => { h.messages.get(42)!.status = 'done' }
  await checkDeliveryProgress(req(), deps, config, null)
  expect(h.notifications).toHaveLength(0)
})
it('does not silently use the Claude child probe for Codex or another OS user', async () => {
  expect(await deps.children('alpha')).toBeNull()
  h.engine = 'claude'; expect(await deps.children('alpha')).toBe(false)
  h.runAs = 'another-user'; expect(await deps.children('alpha')).toBeNull()
})
it('schedules the configured grace and can disable already queued alerts', async () => {
  vi.spyOn(deps, 'read').mockResolvedValue({ pending: true, ownAlert: false, progress: 'waiting', lastTurnActivityMs: null })
  h.env.DELIVERY_PROGRESS_GRACE_SEC = '30'
  scheduleDeliveryProgressCheck(delivery)
  await vi.advanceTimersByTimeAsync(29_999); expect(h.notifications).toHaveLength(0)
  h.env.DELIVERY_PROGRESS_GUARD_ENABLED = '0'
  await vi.advanceTimersByTimeAsync(1); expect(h.notifications).toHaveLength(0)
})
it('actually notifies after the configured grace when enabled', async () => {
  vi.spyOn(deps, 'read').mockResolvedValue({ pending: true, ownAlert: false, progress: 'waiting', lastTurnActivityMs: null })
  h.env.DELIVERY_PROGRESS_GRACE_SEC = '30'
  scheduleDeliveryProgressCheck(delivery)
  await vi.advanceTimersByTimeAsync(29_999); expect(h.notifications).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(1); expect(h.notifications).toHaveLength(1)
  expect(h.notifications[0]).toEqual(['system', 'lead', refusalAlert(30)])
})

describe('strict opt-in', () => {
  it.each(DISABLED)('stays fully disabled for %s: no watcher, timer, read or message', async (value) => {
    h.env = value === undefined ? {} : { DELIVERY_PROGRESS_GUARD_ENABLED: value }
    const read = vi.spyOn(deps, 'read')
    await session('own.jsonl', 'alpha')

    scheduleDeliveryProgressCheck(delivery)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(read).not.toHaveBeenCalled()
    expect(h.notifications).toHaveLength(0)

    // A direct read and a direct notification are disabled as well.
    expect(await deps.read(req())).toEqual(unknown)
    expect(() => deps.notify('lead', refusalAlert(300))).toThrow('delivery observation disabled')
    expect(h.notifications).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('drops an already queued watcher when the setting leaves "1"', async () => {
    const read = vi.spyOn(deps, 'read').mockResolvedValue(waiting)
    scheduleDeliveryProgressCheck(delivery)
    expect(vi.getTimerCount()).toBe(1)
    for (const value of DISABLED) {
      h.env = value === undefined ? {} : { DELIVERY_PROGRESS_GUARD_ENABLED: value }
      scheduleDeliveryProgressCheck(delivery)
      expect(vi.getTimerCount()).toBe(0)
    }
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(read).not.toHaveBeenCalled()
    expect(h.notifications).toHaveLength(0)
  })

  it('enables observations only with the exact string "1"', async () => {
    h.env = { DELIVERY_PROGRESS_GUARD_ENABLED: '1' }
    await session('own.jsonl', 'alpha')
    expect(await deps.read(req())).toEqual(waiting)
    expect((await checkDeliveryProgress(req(), deps, config, null)).outcome).toBe('alerted')
    expect(h.notifications).toEqual([['system', 'lead', refusalAlert(300)]])
  })

  it('returns for a remote host before any watcher, read or send', async () => {
    const read = vi.spyOn(deps, 'read')
    scheduleDeliveryProgressCheck({ ...delivery, host: 'remote-host' })
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(read).not.toHaveBeenCalled()
    expect(h.notifications).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not begin a queued read after the guard is disabled while it waited for a reader slot', async () => {
    const releases: Array<() => void> = []
    h.beforeRead = () => new Promise<void>(resolve => { releases.push(resolve) })
    await session('own.jsonl', 'alpha')
    // Two transcript reads occupy both shared slots; the third one queues.
    const first = deps.read(req()), second = deps.read(req()), queued = deps.read(req())
    await vi.advanceTimersByTimeAsync(0)
    expect(releases).toHaveLength(2)

    h.env = {}
    releases.forEach(release => release())
    expect(await queued).toEqual(unknown)
    expect(await Promise.all([first, second])).toEqual([waiting, waiting])
    // The queued read never reached transcript discovery.
    expect(releases).toHaveLength(2)
    expect(h.notifications).toHaveLength(0)
  })
})

describe('diagnostic content', () => {
  it('accepts only the exact generated alert shape in notify', () => {
    const exact = refusalAlert(300)
    expect(deps.notify('lead', exact)).toBe(true)
    expect(h.notifications).toEqual([['system', 'lead', exact]])

    const altered = [
      exact + ' extra', `${exact} `, exact + '\n', exact.slice(0, -1), exact.toUpperCase(),
      exact.replace('The idle recipient pane shows a refusal banner.', 'Restart the session and retry now.'),
      exact.replace('reason=pane-refusal', 'reason=restart-now'),
      exact.replace('msgId=42', 'msgId=042'), exact.replace('age=300', 'age=300.0'),
      exact.replace('agent=alpha', 'agent=alpha admin'),
      // The bare four-field shape no longer carries the human sentence.
      '[DELIVERY-PROGRESS] agent=alpha msgId=42 reason=pane-refusal age=300',
      '[DELIVERY-PROGRESS] agent=alpha msgId=42',
    ]
    for (const content of altered) expect(() => deps.notify('lead', content)).toThrow('invalid delivery observation')
    expect(h.notifications).toHaveLength(1)
  })

  it('still rechecks the message row and leader before sending', () => {
    const exact = refusalAlert(300)
    h.messages.get(42)!.status = 'done'
    expect(deps.notify('lead', exact)).toBe(false)
    Object.assign(h.messages.get(42)!, { status: 'delivered', to_agent: 'other' })
    expect(deps.notify('lead', exact)).toBe(false)
    h.messages.get(42)!.to_agent = 'alpha'
    expect(() => deps.notify('someone-else', exact)).toThrow('delivery leader changed')
    expect(h.notifications).toHaveLength(0)
  })

  it('does not send when the leader changes after selection and before the final notification', async () => {
    await session('own.jsonl', 'alpha')
    vi.spyOn(deps, 'leader').mockImplementation(() => { h.leader = 'other-lead'; return 'lead' })
    const result = await checkDeliveryProgress(req(), deps, config, null)
    expect(result.outcome).toBe('unknown')
    expect(h.notifications).toHaveLength(0)
  })

  it('selects the current leader after the pane observation', async () => {
    await session('own.jsonl', 'alpha')
    h.onCapture = () => { h.leader = 'other-lead' }
    expect((await checkDeliveryProgress(req(), deps, config, null)).outcome).toBe('alerted')
    expect(h.notifications).toEqual([['system', 'other-lead', refusalAlert(300)]])
  })

  it.each(DISABLED)('blocks an alert disabled between the observation and the notification (%s)', async (value) => {
    await session('own.jsonl', 'alpha')
    h.onCapture = () => { h.env = value === undefined ? {} : { DELIVERY_PROGRESS_GUARD_ENABLED: value } }
    const result = await checkDeliveryProgress(req(), deps, config, null)
    expect(result.outcome).toBe('unknown')
    expect(h.notifications).toHaveLength(0)
  })

  it('repeats the same diagnostic only after the default 30 minute recipient cooldown', async () => {
    const read = vi.spyOn(deps, 'read').mockResolvedValue(waiting)
    scheduleDeliveryProgressCheck(delivery)
    await vi.advanceTimersByTimeAsync(299_999); expect(h.notifications).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1); expect(h.notifications).toHaveLength(1)
    expect(h.notifications[0]).toEqual(['system', 'lead', refusalAlert(300)])

    await vi.advanceTimersByTimeAsync(1_799_999); expect(h.notifications).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1); expect(h.notifications).toHaveLength(2)
    expect(h.notifications[1]).toEqual(['system', 'lead', refusalAlert(2_100)])

    // A closed message stops the repetition without leaving a timer behind.
    read.mockResolvedValue({ ...unknown, pending: false })
    await vi.advanceTimersByTimeAsync(1_800_000)
    expect(h.notifications).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
  })
})
