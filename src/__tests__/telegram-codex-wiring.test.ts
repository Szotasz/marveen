import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { seedAgentConfig } from './helpers/engine-boundary-seed.js'

// TELEGRAMCODEX wiring: validation, start/stop/resume of the bridge, the setup rules, the Claude-watcher guards.

const harness = vi.hoisted(() => ({
  calls: [] as { file: string; args: string[] }[],
  start: vi.fn(), stop: vi.fn(async (_n: string) => {}), running: new Set<string>(),
}))
const { sandbox } = await vi.hoisted(async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path')
  return { sandbox: fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wiring-')) }
})
vi.mock('../config.js', async original => ({
  ...await original<typeof import('../config.js')>(),
  get PROJECT_ROOT() { return sandbox },
  get STORE_DIR() { return join(sandbox, 'store') },
  CHANNEL_PROVIDER: 'telegram',
}))
vi.mock('node:child_process', async original => {
  const cp = await original<typeof import('node:child_process')>()
  return {
    ...cp,
    execFileSync: vi.fn((file: string, args: readonly string[] = []) => {
      harness.calls.push({ file, args: [...args] })
      if (file === 'ps') return spawnSync(file, [...args], { encoding: 'utf-8' }).stdout
      if (file === 'tmux' && args.includes('list-sessions')) return [...harness.running].map(n => `agent-${n}`).join('\n') + '\n'
      if (file === 'bash') return 'export CODEX_HOME=/x && exec codex\n'
      return ''
    }),
  }
})
vi.mock('../platform.js', async original => ({ ...await original<typeof import('../platform.js')>(), makeLazyBinResolver: (n: string) => () => n }))
vi.mock('../web/agent-scaffold.js', () => ({ scaffoldAgentDir: vi.fn() }))
vi.mock('../web/requeue-notice.js', () => ({ requeueAbandonedAndNotify: vi.fn() }))
vi.mock('../notify.js', () => ({ notifyChannel: vi.fn(), notifyTelegram: vi.fn() }))
vi.mock('../web/telegram-codex-bridge.js', async original => ({
  ...await original<typeof import('../web/telegram-codex-bridge.js')>(),
  startTelegramCodexBridge: harness.start,
  stopTelegramCodexBridge: harness.stop,
}))

const agentConfig = await import('../web/agent-config.js')
const proc = await import('../web/agent-process.js')
const { validateAgentEngine } = await import('../web/agent-engine.js')
const { codexChannelSetupRefusal, codexChannelSkipsPluginEnable } = await import('../web/codex-channel-setup.js')
const { MAIN_AGENT_ID } = await import('../config.js')

const REFUSAL = 'Codex agents cannot own channel bindings'
const codexConfigDir = join(sandbox, 'codex-home')
const store = join(sandbox, 'store')
const dirOf = (n: string) => agentConfig.agentDir(n)
const sessionCalls = () => harness.calls.filter(c => c.file === 'tmux' && c.args.includes('new-session'))

function seed(name: string, extra: Record<string, unknown> = {}, engine = 'codex') {
  rmSync(dirOf(name), { recursive: true, force: true })
  mkdirSync(dirOf(name), { recursive: true })
  seedAgentConfig(dirOf(name), name, store, engine === 'codex'
    ? { engine: 'codex', codexConfigDir, codexSandbox: 'full-access', ...extra } : { engine: 'claude', ...extra })
}
function token(name: string, provider: 'telegram' | 'slack' = 'telegram') {
  const d = join(dirOf(name), '.claude', 'channels', provider)
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, '.env'), provider === 'telegram' ? 'TELEGRAM_BOT_TOKEN=123456789:AAFakeTokenForTestsOnly_abcdefghijklmnop\n' : 'SLACK_BOT_TOKEN=xoxb-fixture\n')
}

beforeEach(() => {
  vi.restoreAllMocks()
  harness.calls.length = 0
  harness.start.mockClear(); harness.stop.mockClear(); harness.running.clear()
  rmSync(join(sandbox, 'agents'), { recursive: true, force: true })
  rmSync(codexConfigDir, { recursive: true, force: true })
  mkdirSync(codexConfigDir, { recursive: true })
  writeFileSync(join(codexConfigDir, 'auth.json'), '')
})
afterAll(() => rmSync(sandbox, { recursive: true, force: true }))
mkdirSync(join(sandbox, 'scripts', 'codex-relay'), { recursive: true })
copyFileSync(join(process.cwd(), 'scripts', 'codex-relay', 'relay.mjs'), join(sandbox, 'scripts', 'codex-relay', 'relay.mjs'))
afterEach(async () => { for (const n of ['s1', 's2']) await proc.stopDashboardRelay(n) })

describe('validation (2a, 2b)', () => {
  const base = { engine: 'codex', codexConfigDir: '/Users/x/codex-home' }
  it('allows telegram in both profiles, with and without gromzo', () => {
    for (const codexSandbox of ['relay', 'full-access']) {
      expect(() => validateAgentEngine({ ...base, codexSandbox, channelProvider: 'telegram' })).not.toThrow()
      expect(() => validateAgentEngine({ ...base, codexSandbox, channelProvider: 'telegram', gromzo: true })).not.toThrow()
    }
  })
  it('refuses everything else with the exact text', () => {
    for (const extra of [{ channelProvider: 'slack' }, { channelProvider: 'Telegram' }, { extraChannels: ['slack'] }, { extraChannels: ['telegram'] }, { telegramToken: 'x' }, { gromzo: 'yes' }]) {
      expect(() => validateAgentEngine({ ...base, ...extra }), JSON.stringify(extra)).toThrow(REFUSAL)
    }
    expect(() => validateAgentEngine({ ...base, channelProvider: 'telegram' }, true)).toThrow(REFUSAL)
  })
  it('validateAgentEngineConfig: a telegram token alone passes; slack token and the main agent refuse', () => {
    const cfg = { engine: 'codex', codexConfigDir: '/Users/x/codex-home', channelProvider: 'telegram' }
    seed('v1'); token('v1')
    expect(() => agentConfig.validateAgentEngineConfig('v1', cfg)).not.toThrow()
    seed('v2'); token('v2', 'slack')
    expect(() => agentConfig.validateAgentEngineConfig('v2', cfg)).toThrow(REFUSAL)
    seed('v3'); token('v3'); token('v3', 'slack')
    expect(() => agentConfig.validateAgentEngineConfig('v3', cfg)).toThrow(REFUSAL)
    expect(() => agentConfig.validateAgentEngineConfig(MAIN_AGENT_ID, cfg)).toThrow(REFUSAL)
  })
})

describe('codexTelegramChannel and the start/stop/resume wiring (1, 3)', () => {
  it('true only for a Codex agent on telegram with its own token', () => {
    seed('c1', { channelProvider: 'telegram' }); token('c1')
    expect(proc.codexTelegramChannel('c1')).toBe(true)
    seed('c2', { channelProvider: 'telegram' })
    expect(proc.codexTelegramChannel('c2')).toBe(false)
    seed('c3', { channelProvider: 'slack' }); token('c3');
    expect(proc.codexTelegramChannel('c3')).toBe(false)
    seed('c4', { channelProvider: 'telegram' }, 'claude'); token('c4')
    expect(proc.codexTelegramChannel('c4')).toBe(false)
  })

  it('CODEXTGREPLY1216: agentOwnTelegramBot ignores the engine; codexTelegramChannel needs codex', async () => {
    const { agentOwnTelegramBot } = await import('../web/codex-telegram-channel.js')
    expect(typeof proc.codexTelegramChannel).toBe('function')
    expect(typeof proc.pickAgentProvider).toBe('function')
    seed('o1', { channelProvider: 'telegram' }, 'claude'); token('o1')
    expect(agentOwnTelegramBot('o1')).toBe(true)
    expect(proc.codexTelegramChannel('o1')).toBe(false)
    seed('o2', { channelProvider: 'telegram' }, 'claude')
    expect(agentOwnTelegramBot('o2')).toBe(false)
    expect(proc.codexTelegramChannel('o2')).toBe(false)
    seed('o3', { channelProvider: 'slack' }, 'claude'); token('o3')
    expect(agentOwnTelegramBot('o3')).toBe(false)
    expect(proc.codexTelegramChannel('o3')).toBe(false)
  })

  it('3a/3b: a Codex agent with only its telegram token starts and gets one bridge', async () => {
    seed('s1', { channelProvider: 'telegram' }); token('s1')
    expect(await proc.startAgentProcess('s1')).toEqual({ ok: true })
    expect(sessionCalls()).toHaveLength(1)
    expect(harness.start).toHaveBeenCalledTimes(1)
    expect(harness.start).toHaveBeenCalledWith('s1')
    expect(existsSync(join(sandbox, 'store', 'codex-relay', 's1', 'relay.ready'))).toBe(true) // CODEXTGREPLY1216
  })
  it('3b: no telegram token, no bridge', async () => {
    seed('s2', { channelProvider: 'telegram' })
    expect(await proc.startAgentProcess('s2')).toEqual({ ok: true })
    expect(harness.start).not.toHaveBeenCalled()
    expect(existsSync(join(sandbox, 'store', 'codex-relay', 's2', 'relay.ready'))).toBe(false)
  })
  it('3a: a slack token is refused before launching anything', async () => {
    seed('s3', { channelProvider: 'slack' }); token('s3', 'slack')
    vi.spyOn(agentConfig, 'validateAgentEngineConfig').mockReturnValue({ engine: 'codex', codexConfigDir, codexIdentity: 'seat', codexSandbox: 'full-access' })
    expect(await proc.startAgentProcess('s3')).toEqual({ ok: false, error: REFUSAL })
    expect(harness.calls.filter(c => c.file === 'bash')).toHaveLength(0)
    expect(sessionCalls()).toHaveLength(0)
    expect(harness.start).not.toHaveBeenCalled()
  })
  it('3a: extraChannels refuse even with a telegram token', async () => {
    seed('s4', { channelProvider: 'telegram', extraChannels: ['slack'] }); token('s4')
    vi.spyOn(agentConfig, 'validateAgentEngineConfig').mockReturnValue({ engine: 'codex', codexConfigDir, codexIdentity: 'seat', codexSandbox: 'full-access' })
    expect(await proc.startAgentProcess('s4')).toEqual({ ok: false, error: REFUSAL })
    expect(sessionCalls()).toHaveLength(0)
  })
  it('3c: stop awaits the bridge stop, and a failing stop does not fail the stop', { timeout: 20000 }, async () => {
    seed('p1', { channelProvider: 'telegram' }); token('p1'); harness.running.add('p1')
    let finished = false
    harness.stop.mockImplementationOnce(async () => { await new Promise(r => setTimeout(r, 20)); finished = true })
    const r = await proc.stopAgentProcess('p1')
    expect(r).toEqual({ ok: true })
    expect(harness.stop).toHaveBeenCalledWith('p1')
    expect(finished).toBe(true)
    harness.stop.mockRejectedValueOnce(new Error('boom'))
    expect(await proc.stopAgentProcess('p1')).toEqual({ ok: true })
  })
  it('3c2: the bridge stops before the tmux session is killed, and also when the kill throws', { timeout: 20000 }, async () => {
    seed('p2', { channelProvider: 'telegram' }); token('p2'); harness.running.add('p2')
    const killed = () => harness.calls.some(c => c.file === 'tmux' && c.args.includes('kill-session'))
    let killedAtStop: boolean | undefined
    harness.stop.mockImplementationOnce(async () => { killedAtStop = killed() })
    expect(await proc.stopAgentProcess('p2')).toEqual({ ok: true })
    expect(killedAtStop).toBe(false)
    expect(killed()).toBe(true)
    // A tmux kill that throws: the stop fails, the bridge is stopped all the same.
    harness.stop.mockClear()
    const cp = await import('node:child_process')
    const fake = vi.mocked(cp.execFileSync)
    const base = fake.getMockImplementation()!
    fake.mockImplementation(((file: string, args: readonly string[] = []) => {
      if (file === 'tmux' && args.includes('kill-session')) { harness.calls.push({ file, args: [...args] }); throw new Error('tmux down') }
      return base(file, args)
    }) as typeof base)
    try {
      expect((await proc.stopAgentProcess('p2')).ok).toBe(false)
      expect(harness.stop).toHaveBeenCalledWith('p2')
    } finally {
      fake.mockImplementation(base)
    }
  })
  it('3d: resume starts the bridge only for running Codex agents with the channel', () => {
    seed('r1', { channelProvider: 'telegram' }); token('r1')
    seed('r2', { channelProvider: 'telegram' }); token('r2')
    seed('r3', { channelProvider: 'telegram' })
    seed('r4', { channelProvider: 'telegram' }, 'claude'); token('r4')
    harness.running.add('r1'); harness.running.add('r3'); harness.running.add('r4')
    proc.resumeTelegramCodexBridges()
    expect(harness.start.mock.calls).toEqual([['r1']])
  })
  it('3e: a telegram Codex agent is not a same-provider contender; a Claude agent is', () => {
    seed('k1', { channelProvider: 'telegram' }); token('k1')
    seed('k2', { channelProvider: 'telegram' }, 'claude'); token('k2')
    // k1 and k2 count as "starting" one at a time: k1 alone never reaches 2, k2 + a running peer would.
    expect(proc.countSameProviderChannelContenders('k1')).toBeLessThan(2)
    const src = readFileSync('src/web/agent-process.ts', 'utf8')
    expect(src).toContain('hasChannel: agentHasChannel(n) && !codexTelegramChannel(n)')
  })
})

describe('channel setup rules (4)', () => {
  const ok = { engine: 'codex', provider: 'telegram', extra: false, allowFrom: ['42'] }
  const NEED = "a Codex agent's Telegram channel needs allowFrom (the user ids that may write to it)"
  it('codexChannelSetupRefusal', () => {
    expect(codexChannelSetupRefusal(ok)).toBeNull()
    for (const provider of ['slack', 'discord', 'googlechat', 'teams', 'gromzo', '']) expect(codexChannelSetupRefusal({ ...ok, provider })).toBe(REFUSAL)
    expect(codexChannelSetupRefusal({ ...ok, extra: true })).toBe(REFUSAL)
    for (const allowFrom of [undefined, null, 'x', {}, 5, []]) expect(codexChannelSetupRefusal({ ...ok, allowFrom })).toBe(NEED)
    expect(codexChannelSetupRefusal({ ...ok, provider: 'slack', allowFrom: undefined })).toBe(REFUSAL)
    for (const input of [ok, { ...ok, provider: 'slack', extra: true, allowFrom: [] }, { ...ok, allowFrom: undefined }]) {
      expect(codexChannelSetupRefusal({ ...input, engine: 'claude' })).toBeNull()
    }
  })
  it('codexChannelSkipsPluginEnable', () => {
    expect(codexChannelSkipsPluginEnable('codex')).toBe(true)
    expect(codexChannelSkipsPluginEnable('claude')).toBe(false)
  })
})

describe('Claude watcher guards (5a-5d), source level where a behaviour test needs the whole server', () => {
  const src = (f: string) => readFileSync(join(process.cwd(), f), 'utf8')
  it('5a channel-monitor target list skips a Codex Telegram agent', () => {
    expect(src('src/web/channel-monitor.ts')).toMatch(/isAgentRunning\(a\) && agentHasChannel\(a\) && !codexTelegramChannel\(a\)/)
  })
  it('5b stuck-tool-call-watcher counts it as having no channel', () => {
    expect(src('src/web/stuck-tool-call-watcher.ts')).toMatch(/hasChannel: \(a: string\) => agentHasChannel\(a\) && !codexTelegramChannel\(a\)/)
  })
  it('5c telegram-inbound-replay does not treat it as a telegram agent', () => {
    expect(src('src/web/telegram-inbound-replay.ts')).toMatch(/resolveAgentProvider\(name\) === 'telegram' && !codexTelegramChannel\(name\)/)
  })
  it('5d channel-poller-reap never keeps process.pid as a candidate', () => {
    expect(src('src/web/channel-poller-reap.ts')).toMatch(/if \(pid === process\.pid\) continue/)
  })
  it('a Claude agent with a telegram token is unchanged (still a channel agent)', () => {
    seed('u1', { channelProvider: 'telegram' }, 'claude'); token('u1')
    expect(proc.codexTelegramChannel('u1')).toBe(false)
    expect(proc.agentHasChannel('u1')).toBe(true)
    seed('u2', { channelProvider: 'telegram' }); token('u2')
    expect(proc.agentHasChannel('u2')).toBe(true) // the Codex agent is excluded by codexTelegramChannel, not by agentHasChannel
  })
})
