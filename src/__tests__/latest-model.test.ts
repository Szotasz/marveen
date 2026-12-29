import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type http from 'node:http'
import { Readable } from 'node:stream'

// MODELLATEST1223: an agent can be set to "always the newest Sonnet / Opus" (agent-config.json model
// "latest:sonnet" / "latest:opus"). The concrete model is settled when the agent STARTS and recorded beside the
// choice; every reader sees the recorded one, so nothing changes under a running agent.

const ROOT = mkdtempSync(join(tmpdir(), 'latest-model-'))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: ROOT }))
const h = vi.hoisted(() => ({ cli: null as string | null, codex: '' }))
vi.mock('../web/claude-cli-version.js', async (orig) => ({
  ...(await orig<typeof import('../web/claude-cli-version.js')>()),
  cachedClaudeCliVersion: () => h.cli,
}))

// A Codex engine needs an owner-written record; here it is a variable.
vi.mock('../web/agent-config.js', async (orig) => {
  const actual = await orig<typeof import('../web/agent-config.js')>()
  return { ...actual, readAgentEngineConfigSafe: (name: string) => ({ ...actual.readAgentEngineConfigSafe(name), ...(h.codex === name ? { engine: 'codex' as const } : {}) }) }
})

const cfg = await import('../web/agent-config.js')
const { agentNewerModel } = await import('../web/agent-newer-model.js')
const { latestModelText } = await import('../web/latest-model.js')
const { latestModelSwitchMessage, notifyLatestModelSwitch, settleLatestModelForStart } = await import('../web/latest-model-notify.js')
const { remoteClaudeCliVersion } = await import('../web/claude-cli-version.js')
const { buildRemoteClaudeProbe, buildRemoteLaunchCommand } = await import('../web/ssh-tmux.js')
const { newestClaudeModel } = await import('../web/claude-models.js')
const { modelFallbackIoForTest } = await import('../web/model-fallback-runner.js')

const { tryHandleAgents } = await import('../web/routes/agents.js')
;(await import('../db.js')).initDatabase(':memory:')

async function call(method: string, path: string, body?: unknown): Promise<any> {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = {}
  let out: any = null
  const res: any = { writeHead() { return res }, setHeader() {}, end(c?: string) { if (c) out = JSON.parse(c) } }
  const url = new URL(`http://127.0.0.1:3420${path}`)
  await tryHandleAgents({ req, res, path: url.pathname, method, url, auth: { kind: 'session' } } as any, join(ROOT, 'web'))
  return out
}

const NEW_CLI = '99.0.0'
const OLD_CLI = '2.1.110' // too old for every Sonnet and Opus with a measured minimum
const NEWEST_SONNET = newestClaudeModel('sonnet')
const NEWEST_OPUS = newestClaudeModel('opus')
const HOUR = 3_600_000
const NOW = 1_800_000_000_000

const pathOf = (name: string) => join(ROOT, 'agents', name, 'agent-config.json')
const seed = (name: string, config: unknown) => {
  mkdirSync(join(ROOT, 'agents', name), { recursive: true })
  writeFileSync(pathOf(name), typeof config === 'string' ? config : JSON.stringify(config))
  return name
}
const stored = (name: string) => JSON.parse(readFileSync(pathOf(name), 'utf-8'))
const settle = (name: string, over: Partial<{ cliVersion: string | null; now: number; revertAfterMs: number }> = {}) =>
  cfg.settleAgentLatestModel(name, { now: NOW, revertAfterMs: HOUR, ...over, cliVersion: () => ('cliVersion' in over ? over.cliVersion! : NEW_CLI) })

beforeEach(() => { h.cli = NEW_CLI })

describe('what the choice resolves to', () => {
  it('before its first start: the newest model of the family', () => {
    expect(cfg.readAgentModel(seed('a', { model: 'latest:sonnet' }))).toBe(NEWEST_SONNET)
    expect(cfg.readAgentModel(seed('b', { model: 'latest:opus' }))).toBe(NEWEST_OPUS)
    expect(cfg.resolveAgentModelDetailed('a').source).toBe('explicit_model')
  })

  it('with a CLI too old for the newest one: the newest it can run', () => {
    h.cli = OLD_CLI
    const model = cfg.readAgentModel(seed('a', { model: 'latest:sonnet' }))
    expect(model).not.toBe(NEWEST_SONNET)
    expect(model).toMatch(/^claude-sonnet-/)
  })

  it('a pinned model, an alias and an unknown family stay what they were', () => {
    expect(cfg.readAgentModel(seed('a', { model: 'claude-sonnet-5-5' }))).toBe('claude-sonnet-5-5')
    expect(cfg.readAgentModel(seed('a', { model: 'sonnet' }))).toBe(cfg.resolveModelId('sonnet'))
    expect(cfg.readAgentModel(seed('a', { model: 'latest:other' }))).toBe('latest:other')
  })
})

describe('a start settles the model, nothing else moves it', () => {
  it('a running agent keeps the model it started with when a newer one appears', () => {
    seed('a', { model: 'latest:sonnet', latestModel: { choice: 'latest:sonnet', model: 'claude-sonnet-5-5' } })
    expect(cfg.readAgentModel('a')).toBe('claude-sonnet-5-5')
  })

  it('the next start moves it to the newest, and remembers what it moved from', () => {
    seed('a', { codeMode: true, model: 'latest:sonnet', latestModel: { choice: 'latest:sonnet', model: 'claude-sonnet-5-5' } })
    settle('a')
    expect(stored('a')).toEqual({
      codeMode: true, model: 'latest:sonnet',
      latestModel: { choice: 'latest:sonnet', model: NEWEST_SONNET, switchedFrom: 'claude-sonnet-5-5' },
    })
    expect(cfg.readAgentModel('a')).toBe(NEWEST_SONNET)
  })

  it('the first start records the model without calling it a switch', () => {
    seed('a', { model: 'latest:opus' })
    settle('a')
    expect(stored('a').latestModel).toEqual({ choice: 'latest:opus', model: NEWEST_OPUS })
  })

  it('an unmeasured CLI keeps the recorded model: it is known to start', () => {
    seed('a', { model: 'latest:sonnet', latestModel: { choice: 'latest:sonnet', model: 'claude-sonnet-5-5' } })
    settle('a', { cliVersion: null })
    expect(cfg.readAgentModel('a')).toBe('claude-sonnet-5-5')
  })

  it('a start repeated before the message went out keeps the original "from"', () => {
    seed('a', { model: 'latest:sonnet', latestModel: { choice: 'latest:sonnet', model: NEWEST_SONNET, switchedFrom: 'claude-sonnet-5' } })
    settle('a')
    expect(stored('a').latestModel.switchedFrom).toBe('claude-sonnet-5')
  })

  it('a record of the other choice, or a broken one, is not used', () => {
    seed('a', { model: 'latest:opus', latestModel: { choice: 'latest:sonnet', model: 'claude-sonnet-5-5' } })
    expect(cfg.readAgentModel('a')).toBe(NEWEST_OPUS)
    for (const broken of ['x', 7, null, [], { choice: 'latest:opus' }, { choice: 'latest:opus', model: "a' b" }]) {
      seed('a', { model: 'latest:opus', latestModel: broken })
      expect(cfg.readAgentModel('a')).toBe(NEWEST_OPUS)
    }
  })

  it('leaves an agent with a pinned model untouched, byte for byte', () => {
    const raw = '{"model":"claude-sonnet-5-5"}'
    seed('a', raw)
    settle('a')
    expect(readFileSync(pathOf('a'), 'utf-8')).toBe(raw)
  })

  it('choosing a model again drops the record', () => {
    seed('a', { model: 'latest:sonnet', latestModel: { choice: 'latest:sonnet', model: 'claude-sonnet-5-5' } })
    cfg.writeAgentModel('a', 'claude-opus-5')
    expect(stored('a')).toEqual({ model: 'claude-opus-5' })
  })
})

describe('the usage-limit fallback does not lose the choice', () => {
  const io = modelFallbackIoForTest
  beforeEach(() => { seed('a', { model: 'latest:sonnet', latestModel: { choice: 'latest:sonnet', model: 'claude-sonnet-5-5' } }) })

  it('a downgrade is kept beside the choice, through the restart it causes', () => {
    io.applyModelAction('a', { kind: 'downgrade', model: 'claude-haiku-4-5' }, NOW)
    expect(stored('a').model).toBe('latest:sonnet')
    expect(cfg.readAgentModel('a')).toBe('claude-haiku-4-5')
    settle('a', { now: NOW + 1000 })
    expect(cfg.readAgentModel('a')).toBe('claude-haiku-4-5')
    expect(cfg.agentLatestModel('a')?.fallback).toBe(true)
  })

  it('the revert returns to the choice, not to the chain\'s first model', () => {
    io.applyModelAction('a', { kind: 'downgrade', model: 'claude-haiku-4-5' }, NOW)
    io.applyModelAction('a', { kind: 'revert', model: 'claude-opus-5' }, NOW + HOUR)
    settle('a', { now: NOW + HOUR })
    expect(cfg.readAgentModel('a')).toBe(NEWEST_SONNET)
    expect(cfg.agentLatestModel('a')).toEqual({ choice: 'latest:sonnet', model: NEWEST_SONNET, fallback: false })
  })

  it('the time of the downgrade survives a dashboard restart', () => {
    expect(io.downgradedAtOf('a')).toBeNull()
    io.applyModelAction('a', { kind: 'downgrade', model: 'claude-haiku-4-5' }, NOW)
    expect(io.downgradedAtOf('a')).toBe(NOW)
  })

  it('a start past the revert window returns to the newest by itself', () => {
    io.applyModelAction('a', { kind: 'downgrade', model: 'claude-haiku-4-5' }, NOW)
    settle('a', { now: NOW + HOUR })
    expect(cfg.readAgentModel('a')).toBe(NEWEST_SONNET)
  })

  it('a pinned agent is written as before', () => {
    seed('p', { model: 'claude-opus-5' })
    io.applyModelAction('p', { kind: 'downgrade', model: 'claude-haiku-4-5' }, NOW)
    expect(stored('p')).toEqual({ model: 'claude-haiku-4-5' })
  })
})

describe('the owner hears about a switch once', () => {
  const switched = () => seed('a', { displayName: 'Anna', model: 'latest:sonnet', latestModel: { choice: 'latest:sonnet', model: 'claude-sonnet-5-6', switchedFrom: 'claude-sonnet-5-5' } })

  it('names the agent and both models, in both languages', () => {
    expect(latestModelSwitchMessage('Anna', 'claude-sonnet-5-5', 'claude-sonnet-5-6', 'hu')).toMatch(/Anna.*Sonnet 5\.5 → Sonnet 5\.6/s)
    expect(latestModelSwitchMessage('Anna', 'claude-sonnet-5-5', 'claude-sonnet-5-6', 'en')).toMatch(/Anna.*Sonnet 5\.5 → Sonnet 5\.6/s)
  })

  it('is sent once, and the record of the switch goes away', async () => {
    switched()
    const sent: string[] = []
    const notify = async (s: string) => { sent.push(s); return true }
    expect(await notifyLatestModelSwitch('a', { notify, enabled: true, lang: 'hu' })).toBe('sent')
    expect(await notifyLatestModelSwitch('a', { notify, enabled: true, lang: 'hu' })).toBe('none')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('Anna')
    expect(stored('a').latestModel).toEqual({ choice: 'latest:sonnet', model: 'claude-sonnet-5-6' })
  })

  it('a failed delivery is tried again at the next start', async () => {
    switched()
    expect(await notifyLatestModelSwitch('a', { notify: async () => false, enabled: true, lang: 'hu' })).toBe('failed')
    expect(await notifyLatestModelSwitch('a', { notify: async () => { throw new Error('x') }, enabled: true, lang: 'hu' })).toBe('failed')
    expect(stored('a').latestModel.switchedFrom).toBe('claude-sonnet-5-5')
  })

  it('with the model messages off nothing is sent, now or later', async () => {
    switched()
    const notify = vi.fn(async () => true)
    expect(await notifyLatestModelSwitch('a', { notify, enabled: false, lang: 'hu' })).toBe('disabled')
    expect(notify).not.toHaveBeenCalled()
    expect(stored('a').latestModel.switchedFrom).toBeUndefined()
  })

  it('no switch, a pinned model and no config at all: nothing', async () => {
    const notify = vi.fn(async () => true)
    seed('a', { model: 'claude-sonnet-5-5' })
    expect(await notifyLatestModelSwitch('a', { notify, enabled: true })).toBe('none')
    expect(await notifyLatestModelSwitch('missing', { notify, enabled: true })).toBe('none')
    expect(notify).not.toHaveBeenCalled()
  })
})

describe('the start path', () => {
  const SRC = readFileSync(new URL('../web/agent-process.ts', import.meta.url), 'utf-8')
  const LOCAL = SRC.slice(SRC.indexOf('export async function startAgentProcess('), SRC.indexOf('export async function restartAgentProcess('))
  const REMOTE = SRC.slice(SRC.indexOf('function startRemoteAgentProcess('), SRC.indexOf('export interface StartOpts'))

  it('settles after the already-running check and before it reads the model; tells the owner after the session is up', () => {
    const at = (s: string, from = 0) => { const i = LOCAL.indexOf(s, from); expect(i, s).toBeGreaterThan(-1); return i }
    const settleAt = at('settleLatestModelForStart(name)')
    expect(LOCAL.lastIndexOf("if (isAgentRunning(name)) return { ok: false", settleAt)).toBeGreaterThan(-1)
    expect(settleAt).toBeLessThan(at('const resolvedModel = resolveAgentModelDetailed(name)'))
    expect(at('void notifyLatestModelSwitch(name)')).toBeGreaterThan(at("runTmux(startTarget, ['new-session'"))
  })

  it('a remote agent does the same, by the version of its own host', () => {
    expect(REMOTE).toContain("buildRemoteClaudeProbe(host, 'which claude')")
    const settleAt = REMOTE.indexOf('settleLatestModelForStart(name, () => remoteClaudeCliVersion(host))')
    expect(settleAt).toBeGreaterThan(REMOTE.indexOf("if (state === 'running') return"))
    expect(settleAt).toBeLessThan(REMOTE.indexOf('const model = readAgentModel(name)'))
    expect(REMOTE.indexOf('void notifyLatestModelSwitch(name)')).toBeGreaterThan(REMOTE.indexOf("['new-session'"))
  })
})

// LATESTMODELREMOTE1223: the CLI that has to run the model is the one on the agent's host, not the dashboard's.
describe('the version of a remote host decides for its agent', () => {
  const RECORD = { choice: 'latest:sonnet', model: 'claude-sonnet-5' }
  const start = (remote: string | null) => {
    seed('r', { model: 'latest:sonnet', latestModel: RECORD })
    process.env.MARVEEN_CLAUDE_CLI_VERSION = NEW_CLI // the dashboard's own CLI is new enough for every model
    try { settleLatestModelForStart('r', () => remote) } finally { delete process.env.MARVEEN_CLAUDE_CLI_VERSION }
    return cfg.readAgentModel('r')
  }

  it('an older one, or one that cannot be measured, keeps the recorded model', () => {
    expect(start(OLD_CLI)).toBe('claude-sonnet-5')
    expect(start(null)).toBe('claude-sonnet-5')
    expect(stored('r').latestModel).toEqual(RECORD)
  })

  it('a new enough one switches', () => {
    expect(start(NEW_CLI)).toBe(NEWEST_SONNET)
    expect(stored('r').latestModel.switchedFrom).toBe('claude-sonnet-5')
  })

  it('a local agent goes by the dashboard\'s CLI, as before', () => {
    seed('l', { model: 'latest:sonnet', latestModel: RECORD })
    process.env.MARVEEN_CLAUDE_CLI_VERSION = NEW_CLI
    try { settleLatestModelForStart('l') } finally { delete process.env.MARVEEN_CLAUDE_CLI_VERSION }
    expect(cfg.readAgentModel('l')).toBe(NEWEST_SONNET)
  })

  it('is read over ssh, from the line Claude Code prints and from no other', () => {
    const asked: string[][] = []
    const from = (out: string) => remoteClaudeCliVersion('user@laptop', (file, args) => { asked.push([file, ...args]); return out })
    expect(from('2.1.354 (Claude Code)\n')).toBe('2.1.354')
    expect(from('Welcome to Ubuntu 24.04.3 LTS\n2.1.110 (Claude Code)\n')).toBe('2.1.110')
    expect(from('Welcome to Ubuntu 24.04.3 LTS\n')).toBeNull()
    expect(from('')).toBeNull()
    expect(asked[0][0]).toBe('ssh')
    expect(asked[0].at(-2)).toBe('user@laptop')
    expect(asked[0].at(-1)).toMatch(/ && claude --version$/)
  })

  it('is asked of the claude the launch command starts, also with two installs on the host', () => {
    const home = join(ROOT, 'remote-home')
    const other = join(ROOT, 'remote-other')
    for (const [dir, version] of [[join(home, '.local', 'bin'), OLD_CLI], [other, NEW_CLI]]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'claude'), `#!/bin/sh\necho "${version} (Claude Code)"\n`, { mode: 0o755 })
    }
    const onHost = (cmd: string) =>
      execFileSync('/bin/sh', ['-c', cmd], { encoding: 'utf-8', env: { HOME: home, PATH: `${other}:/usr/bin:/bin` } })
    expect(onHost('claude --version')).toContain(NEW_CLI) // the bare ssh PATH finds the other install
    expect(onHost(buildRemoteLaunchCommand({ workdir: home, model: 'm', continue: false }))).toContain(OLD_CLI)
    expect(remoteClaudeCliVersion('user@laptop', (_file, args) => onHost(args.at(-1)!))).toBe(OLD_CLI)
    // the check before the start looks for that one too
    expect(onHost(buildRemoteClaudeProbe('user@laptop', 'which claude').args.at(-1)!).trim()).toBe(join(home, '.local', 'bin', 'claude'))
  })

  it('a failed ssh is an unmeasured version, not an error', () => {
    expect(remoteClaudeCliVersion('user@laptop', () => { throw new Error('timeout') })).toBeNull()
  })
})

describe('the watchdog starts the recorded model, never the choice itself', () => {
  const SH = readFileSync(new URL('../../scripts/watchdog.sh', import.meta.url), 'utf-8')
  const END = '|| echo "claude-haiku-4-5")\n'
  const START = SH.indexOf('  MODEL=$(python3')
  const LINE = SH.slice(START, SH.indexOf(END, START) + END.length)
  const model = (config: unknown) => {
    seed('w', config)
    return execFileSync('bash', ['-c', `AGENT_DIR="$1"\n${LINE}\nprintf %s "$MODEL"`, 'bash', join(ROOT, 'agents', 'w')], { encoding: 'utf-8' })
  }
  it('reads it from the record, the fallback first', () => {
    expect(model({ model: 'latest:sonnet', latestModel: { choice: 'latest:sonnet', model: 'claude-sonnet-5-5' } })).toBe('claude-sonnet-5-5')
    expect(model({ model: 'latest:sonnet', latestModel: { choice: 'latest:sonnet', model: 'claude-sonnet-5-5', fallback: { model: 'claude-haiku-4-5', at: 1 } } })).toBe('claude-haiku-4-5')
  })
  it('without a usable record: the CLI\'s own alias of the family', () => {
    expect(model({ model: 'latest:opus' })).toBe('opus')
    expect(model({ model: 'latest:opus', latestModel: 'x' })).toBe('opus')
    expect(model({ model: 'latest:opus', latestModel: { choice: 'latest:sonnet', model: 'claude-sonnet-5-5' } })).toBe('opus')
  })
  it('a pinned model, no model and a broken file are as before', () => {
    expect(model({ model: 'claude-opus-5' })).toBe('claude-opus-5')
    expect(model({})).toBe('claude-haiku-4-5')
    expect(model('{broken')).toBe('claude-haiku-4-5')
  })
})

describe('what the dashboard shows', () => {
  it('the agent API gets the choice, the model and whether it is a fallback', () => {
    seed('a', { model: 'latest:sonnet', latestModel: { choice: 'latest:sonnet', model: 'claude-sonnet-5-5' } })
    expect(cfg.agentLatestModel('a')).toEqual({ choice: 'latest:sonnet', model: 'claude-sonnet-5-5', fallback: false })
    expect(cfg.agentLatestModel(seed('a', { model: 'claude-sonnet-5-5' }))).toBeNull()
    expect(cfg.agentLatestModel(seed('a', '{broken'))).toBeNull()
  })

  it('GET /api/agents/<id> carries it with a readable name; a custom provider or a Codex engine has none', async () => {
    const rec = { model: 'latest:sonnet', latestModel: { choice: 'latest:sonnet', model: 'claude-sonnet-5-5' } }
    seed('a', rec)
    expect(await call('GET', '/api/agents/a')).toMatchObject({ model: 'claude-sonnet-5-5', latestModel: { choice: 'latest:sonnet', label: 'Sonnet 5.5', fallback: false }, newerModel: null })
    seed('a', { ...rec, customProvider: 'prov' })
    expect((await call('GET', '/api/agents/a')).latestModel).toBeNull()
    seed('a', rec)
    h.codex = 'a'
    expect((await call('GET', '/api/agents/a')).latestModel).toBeNull()
    h.codex = ''
    seed('a', { model: 'claude-sonnet-5-5' })
    expect((await call('GET', '/api/agents/a')).latestModel).toBeNull()
  })

  it('saving the choice stores the choice, not the model behind it', async () => {
    seed('a', { model: 'claude-sonnet-5-5' })
    expect(await call('PUT', '/api/agents/a', { model: 'latest:opus', customProvider: null })).toEqual({ ok: true })
    expect(stored('a').model).toBe('latest:opus')
  })

  it('the model analysis judges it by the model of its next start', async () => {
    seed('a', { model: 'latest:sonnet', latestModel: { choice: 'latest:sonnet', model: 'claude-sonnet-5-5' } })
    const { results } = await call('POST', '/api/agents/model-suggest', {})
    const row = results.find((r: { agent: string }) => r.agent === 'a')
    expect(row).toMatchObject({ currentModel: NEWEST_SONNET, suggestedModel: NEWEST_SONNET, changeAdvised: false })
  })

  it('no "a newer model is available" hint: it switches by itself at the next start', () => {
    seed('a', { model: 'latest:sonnet', latestModel: { choice: 'latest:sonnet', model: 'claude-sonnet-5-5' } })
    expect(agentNewerModel('a')).toBeNull()
  })

  it('the choice has a readable name for texts, a concrete model has none', () => {
    expect(latestModelText('latest:sonnet', 'hu')).toBe('mindig a legújabb Sonnet')
    expect(latestModelText('latest:opus', 'en')).toBe('always the newest Opus')
    expect(latestModelText('claude-opus-5', 'hu')).toBeNull()
  })
})
