import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const h = vi.hoisted(() => ({
  root: '', engine: 'codex', runAs: null as string | null, children: false as boolean | null,
  env: {} as Record<string, string>, files: [] as Array<{ path: string; mtimeMs: number }>,
  messages: new Map<number, { to_agent: string; from_agent: string; content: string; status: string }>(),
  notifications: [] as unknown[][], onCapture: () => {},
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
vi.mock('../web/codex-transcript-root.js', () => ({ codexSessionDirsFor: async () => ['synthetic'], codexRolloutFiles: async () => h.files }))
vi.mock('../web/context-restart-gate-runner.js', () => ({ gatherGateInputs: () => ({ inputs: { hasChildProcesses: h.children } }) }))
vi.mock('../web/agent-team.js', () => ({ readAgentTeam: () => ({ reportsTo: 'lead' }) }))

import { deliveryProgressRuntimeDeps as deps, resetDeliveryProgressRuntime, scheduleDeliveryProgressCheck } from '../web/delivery-progress-runtime.js'
import { checkDeliveryProgress } from '../web/delivery-progress-watch.js'

const NOW = 1_700_000_000_000
const req = () => ({ agent: 'alpha', msgId: 42, sentAtMs: NOW - 300_000, local: true })
const config = { graceMs: 300_000, cooldownMs: 1_800_000, pollMs: 60_000, maxAgeMs: 86_400_000, maxAgents: 128, maxMessages: 32 }
beforeEach(async () => {
  vi.useFakeTimers(); vi.setSystemTime(NOW)
  h.root = await mkdtemp(join(tmpdir(), 'delivery-runtime-'))
  h.engine = 'codex'; h.runAs = null; h.children = false; h.env = {}; h.files = []; h.notifications = []; h.onCapture = () => {}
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
  expect(JSON.stringify(h.notifications)).not.toMatch(/PRIVATE_FIXTURE|PANE_FIXTURE/)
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
  scheduleDeliveryProgressCheck({ toAgent: 'alpha', msgIds: [42], sentAtMs: NOW, host: null })
  await vi.advanceTimersByTimeAsync(29_999); expect(h.notifications).toHaveLength(0)
  h.env.DELIVERY_PROGRESS_GUARD_ENABLED = '0'
  await vi.advanceTimersByTimeAsync(1); expect(h.notifications).toHaveLength(0)
})
it('actually notifies after the configured grace when enabled', async () => {
  vi.spyOn(deps, 'read').mockResolvedValue({ pending: true, ownAlert: false, progress: 'waiting', lastTurnActivityMs: null })
  h.env.DELIVERY_PROGRESS_GRACE_SEC = '30'
  scheduleDeliveryProgressCheck({ toAgent: 'alpha', msgIds: [42], sentAtMs: NOW, host: null })
  await vi.advanceTimersByTimeAsync(29_999); expect(h.notifications).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(1); expect(h.notifications).toHaveLength(1)
})
