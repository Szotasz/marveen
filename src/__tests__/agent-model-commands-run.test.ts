// AGENTEFFORT1211 review round: the chat-side runner (/model <agent> ... -> runAgentModel: the effort write, the main
// agent's live /effort with its busy retry and the hold it must not leave behind), the REAL liveUltracodeDeps wiring
// (session names, the quiet verdict, the send, the pane read, the pane-process identity, the scheduled-task warning)
// and the expiry timer (armed on an on, re-armed from the file at boot, firing the sweep).
//
// Only the edges are mocked: tmux (agent-process's run state / pane / pane pid, the gate runner's inputs and send), the
// main session's /effort (main-model's setEffort), the scheduled-task list and the owner notice. PROJECT_ROOT and
// STORE_DIR are a temp dir: the settings override, the hold, the pending write and the ultracode state live there.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const sandbox = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os')
  const realRoot = path.resolve(__dirname, '..', '..')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-model-run-'))
  for (const d of ['templates', 'scripts', 'src']) fs.symlinkSync(path.join(realRoot, d), path.join(root, d))
  fs.mkdirSync(path.join(root, 'agents'))
  fs.mkdirSync(path.join(root, 'store'))
  const box = {
    running: true,
    busy: false,
    panes: {} as Record<string, string>,
    pids: {} as Record<string, number>,
    sent: [] as Array<[string, string]>,
    notes: [] as string[],
    mainOwnDir: null as string | null,
    setEffort: { ok: true, text: 'Effort: max.' } as { ok: boolean; text: string; busy?: boolean },
    effortCalls: [] as string[],
  }
  return { root, box }
})
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: sandbox.root, STORE_DIR: join(sandbox.root, 'store') }))
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-process.js')>()),
  agentRunState: () => (sandbox.box.running ? 'running' : 'stopped'),
  capturePane: (session: string) => sandbox.box.panes[session] ?? null,
  panePidOf: (session: string) => sandbox.box.pids[session] ?? null,
  mainAgentConfigDirIfSeparate: () => sandbox.box.mainOwnDir,
}))
vi.mock('../web/context-restart-gate-runner.js', async (orig) => ({
  ...(await orig<typeof import('../web/context-restart-gate-runner.js')>()),
  gatherGateInputs: (_name: string, nowMs: number) => ({
    cfg: {}, session: '', workingDir: '', mcpPatterns: [],
    inputs: {
      nowMs, contextTokens: 1000, paneState: sandbox.box.busy ? 'busy' : 'idle', paneUsageLimited: false, hardGuardPhase: 'idle',
      pendingOutboundCount: 0, hasStaleOutbound: false, hasChildProcesses: false, msSinceTranscriptWrite: 60_000, msSinceTurnActivity: 60_000,
    },
  }),
  sendSlashCommand: async (session: string, command: string) => {
    sandbox.box.sent.push([session, command])
    const p = sandbox.box.panes
    p[session] = (p[session] ?? '') + (command.endsWith(' on') ? '\n⎿ Ultracode on (this session only): x. Effort stays high.\n' : '\n⎿ Ultracode off. Effort stays high.\n')
  },
}))
vi.mock('../web/main-model.js', async (orig) => ({
  ...(await orig<typeof import('../web/main-model.js')>()),
  setEffort: async (level: string) => { sandbox.box.effortCalls.push(level); return sandbox.box.setEffort },
}))
vi.mock('../web/scheduled-tasks-io.js', async (orig) => ({
  ...(await orig<typeof import('../web/scheduled-tasks-io.js')>()),
  listScheduledTasks: () => [
    { name: 'uc-run-heartbeat', agent: 'uc-run-agent', enabled: true, type: 'heartbeat' },
    { name: 'uc-run-shell', agent: 'uc-run-agent', enabled: true, type: 'command' },
    { name: 'uc-run-off', agent: 'uc-run-agent', enabled: false, type: 'task' },
  ],
}))
vi.mock('../notify.js', async (orig) => ({
  ...(await orig<typeof import('../notify.js')>()),
  notifyChannel: async (text: string) => { sandbox.box.notes.push(text); return true },
}))

const { runAgentModel, liveUltracodeDeps, scheduleUltracodeExpiry, armUltracodeExpiryFromFile, sessionIdentityOf, dropEffortHold } =
  await import('../web/agent-model-commands.js')
const { readUltracodeState, writeUltracodeState, startTicksFromProcStat, _resetUltracodeForTest } = await import('../web/agent-ultracode.js')
const { readHold, writeHold, MODEL_HOLD_FILE } = await import('../web/main-model.js')
const { readPendingWrite } = await import('../web/pending-write.js')
const { getEffectiveSettingValue, clearOverride } = await import('../settings-store.js')
const { MAIN_AGENT_ID } = await import('../config.js')
const { MAIN_CHANNELS_SESSION } = await import('../web/main-agent.js')

const AGENT = 'uc-run-agent'
const { box } = sandbox
const SUB_SESSION = `agent-${AGENT}`

function ctx() {
  const out: string[] = []
  return { out, ownerId: 1, now: Date.now(), reply: async (t: string) => { out.push(t) } }
}

beforeAll(() => {
  mkdirSync(join(sandbox.root, 'agents', AGENT), { recursive: true })
  writeFileSync(join(sandbox.root, 'agents', AGENT, 'agent-config.json'), '{}')
})
beforeEach(() => {
  _resetUltracodeForTest()
  scheduleUltracodeExpiry(null)
  clearOverride('AGENT_EFFORT_LEVEL')
  for (const f of ['agent-ultracode.json', 'main-model-hold.json', 'pending-write.json']) rmSync(join(sandbox.root, 'store', f), { force: true })
  Object.assign(box, { running: true, busy: false, panes: { [SUB_SESSION]: '❯ ', [MAIN_CHANNELS_SESSION]: '❯ ' }, pids: { [SUB_SESSION]: 4242, [MAIN_CHANNELS_SESSION]: 4343 }, sent: [], notes: [], mainOwnDir: null, setEffort: { ok: true, text: 'Effort: max.' }, effortCalls: [] })
})
afterEach(() => { vi.useRealTimers(); scheduleUltracodeExpiry(null) })
afterAll(() => rmSync(sandbox.root, { recursive: true, force: true }))

describe('runAgentModel: effort', () => {
  it('a sub-agent: its own AGENT_EFFORT_LEVEL pair, applied at the next start; a running one is told so', async () => {
    const c = ctx()
    await runAgentModel(c, [AGENT, 'xhigh'])
    expect(getEffectiveSettingValue('AGENT_EFFORT_LEVEL')).toBe(`${AGENT}=xhigh`)
    expect(c.out[0]).toMatch(new RegExp(`Effort: ${AGENT} -> xhigh \\(tartós\\)`))
    expect(c.out[0]).toMatch(/következő indításakor lép életbe/)
    expect(c.out[0]).toMatch(/Most fut: a mostani munkamenete a régi szinten marad/)
    expect(box.effortCalls).toEqual([]) // a sub-agent's running session is not typed into (the env pins it)
    await runAgentModel(c, [AGENT, 'default'])
    expect(getEffectiveSettingValue('AGENT_EFFORT_LEVEL')).toBe('')
    expect(c.out[1]).toMatch(/saját beállítása törölve/)
  })

  it('the main agent: persistent pair + /effort into its session; an effort-only hold is cleared (its expiry would type the old level)', async () => {
    writeHold(MODEL_HOLD_FILE, { model: null, name: 'low', revert_to: null, effort: 'low', revert_effort: 'medium', until: Date.now() + 3600_000, set_at: Date.now(), verify_pending: false, blocked_since: null, block_alert_at: null })
    const c = ctx()
    await runAgentModel(c, [MAIN_AGENT_ID, 'max'])
    expect(box.effortCalls).toEqual(['max'])
    expect(getEffectiveSettingValue('AGENT_EFFORT_LEVEL')).toBe(`${MAIN_AGENT_ID}=max`)
    expect(readHold(MODEL_HOLD_FILE).state).toBeNull()
    expect(c.out[0]).toMatch(/ideiglenes effort-tartás \(low\) törölve/)
    expect(c.out[0]).toMatch(/Most is: Effort: max\./)
    expect(c.out[0]).toMatch(/közös ~\/\.claude-ot használja/) // no own config dir: the persistent part does not reach a start
  })

  it('the main agent with a model hold: the model and its revert stay, only the effort part goes', () => {
    writeHold(MODEL_HOLD_FILE, { model: 'claude-opus-5', name: 'opus', revert_to: 'claude-sonnet-5', effort: 'low', revert_effort: 'high', until: Date.now() + 3600_000, set_at: Date.now(), verify_pending: false, blocked_since: null, block_alert_at: null })
    const disarmed: Array<number | null> = []
    expect(dropEffortHold(MODEL_HOLD_FILE, (u) => disarmed.push(u))).toBe('low')
    expect(readHold(MODEL_HOLD_FILE).state).toMatchObject({ model: 'claude-opus-5', revert_to: 'claude-sonnet-5', effort: null, revert_effort: null })
    expect(disarmed).toEqual([]) // the model hold's own timer stays
    expect(dropEffortHold(MODEL_HOLD_FILE)).toBeNull()
  })

  it('the main agent busy: the pair is written, the live /effort is queued for the turn end (withRetry)', async () => {
    box.setEffort = { ok: false, busy: true, text: 'Nem állítottam: a session épp dolgozik.' }
    const c = ctx()
    await runAgentModel(c, [MAIN_AGENT_ID, 'high'])
    expect(getEffectiveSettingValue('AGENT_EFFORT_LEVEL')).toBe(`${MAIN_AGENT_ID}=high`)
    expect(c.out[0]).toMatch(/A kör végén megpróbálom/)
    expect(readPendingWrite()?.text).toBe(`/model ${MAIN_AGENT_ID} high`)
  })

  it('a word that is not a level or an agent is refused without writing', async () => {
    const c = ctx()
    await runAgentModel(c, [AGENT, 'turbo'])
    await runAgentModel(c, ['no-such-agent', 'high'])
    expect(c.out[0]).toMatch(/Nem értem/)
    expect(c.out[1]).toMatch(/Nincs ilyen ügynök/)
    expect(getEffectiveSettingValue('AGENT_EFFORT_LEVEL')).toBe('')
  })
})

describe('the real liveUltracodeDeps wiring', () => {
  it('a sub-agent: typed into agent-<name>, read back from that pane, the pane process recorded, scheduled LLM tasks named', async () => {
    const c = ctx()
    await runAgentModel(c, [AGENT, 'ultracode', 'on', '30m'])
    expect(box.sent).toEqual([[SUB_SESSION, '/effort ultracode on']])
    expect(c.out[0]).toMatch(new RegExp(`Ultracode bekapcsolva: ${AGENT}`))
    // the command-type task runs no model turn and the disabled one does not run: only the heartbeat is named
    expect(c.out[0]).toMatch(/1 ütemezett feladat ébreszti \(uc-run-heartbeat\)/)
    const e = readUltracodeState(liveUltracodeDeps.file).state[AGENT]
    expect(liveUltracodeDeps.file).toBe(join(sandbox.root, 'store', 'agent-ultracode.json'))
    expect(e).toMatchObject({ on: true, applied_session: expect.stringMatching(/^4242:/) })
    await runAgentModel(c, [AGENT, 'ultracode', 'off'])
    expect(box.sent.at(-1)).toEqual([SUB_SESSION, '/effort ultracode off'])
    expect(readUltracodeState(liveUltracodeDeps.file).state[AGENT]).toBeUndefined()
  })

  it('the main agent: its channels session, not agent-<id>', async () => {
    const c = ctx()
    await runAgentModel(c, [MAIN_AGENT_ID, 'ultracode', 'on'])
    expect(box.sent).toEqual([[MAIN_CHANNELS_SESSION, '/effort ultracode on']])
  })

  it('a busy pane (the real switchVerdict on the gate inputs): nothing typed, the entry waits', async () => {
    box.busy = true
    const c = ctx()
    await runAgentModel(c, [AGENT, 'ultracode', 'on'])
    expect(box.sent).toEqual([])
    expect(c.out[0]).toMatch(/Elmentve: .* épp dolgozik/)
    expect(readUltracodeState(liveUltracodeDeps.file).state[AGENT]).toMatchObject({ on: true, applied_at: null })
  })

  it('the pane-process identity: pid plus the start time; another pid is another identity', () => {
    const me = sessionIdentityOf('x', () => process.pid) as string
    expect(me.startsWith(`${process.pid}:`)).toBe(true)
    if (existsSync(`/proc/${process.pid}/stat`)) {
      expect(me).toBe(`${process.pid}:${startTicksFromProcStat(readFileSync(`/proc/${process.pid}/stat`, 'utf-8'))}`)
    }
    expect(sessionIdentityOf('x', () => null)).toBeNull()
    expect(sessionIdentityOf('x', () => process.ppid)).not.toBe(me)
  })

  it('startTicksFromProcStat: field 22, counted after a command name that holds spaces and parentheses', () => {
    const rest = Array.from({ length: 30 }, (_, i) => String(i + 3)) // fields 3..32
    rest[0] = 'S'
    expect(startTicksFromProcStat(`1234 (claude (x) y) ${rest.join(' ')}`)).toBe('22')
    expect(startTicksFromProcStat('garbage')).toBeNull()
    expect(startTicksFromProcStat('1 (a) S 1 2')).toBeNull()
  })
})

describe('the expiry timer', () => {
  it('an on arms it at the window end; when it fires, the sweep types the off and tells the owner', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const c = ctx()
    const p = runAgentModel(c, [AGENT, 'ultracode', 'on', '30m'])
    await vi.advanceTimersByTimeAsync(1000) // the answer read's sleeps
    await p
    expect(box.sent).toEqual([[SUB_SESSION, '/effort ultracode on']])
    await vi.advanceTimersByTimeAsync(29 * 60_000)
    expect(box.sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(box.sent.at(-1)).toEqual([SUB_SESSION, '/effort ultracode off'])
    expect(box.notes).toEqual([expect.stringMatching(new RegExp(`^Ultracode lejárt: ${AGENT}, kikapcsolva`))])
    expect(readUltracodeState(liveUltracodeDeps.file).state[AGENT]).toBeUndefined()
  })

  it('at boot it is re-armed from the file (the earliest end of an open window)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const now = Date.now()
    writeUltracodeState({
      [AGENT]: { on: true, until: now + 10 * 60_000, set_at: now, applied_at: now, applied_session: null, owner_off: false, expired: false, blocked_since: null, block_alert_at: null },
    }, liveUltracodeDeps.file)
    armUltracodeExpiryFromFile(liveUltracodeDeps.file)
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    expect(box.sent).toEqual([])
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(box.sent).toEqual([[SUB_SESSION, '/effort ultracode off']])
  })
})
