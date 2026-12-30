// A Claude config dir switch since the last launch makes the next start fresh; the resume log names the transcript.
import { describe, it, expect, vi, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, utimesSync, symlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmpRoot = mkdtempSync(join(tmpdir(), 'config-dir-switch-'))
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: tmpRoot }))

const { readAgentProjectsRootLaunched, writeAgentProjectsRootLaunched } = await import('../web/agent-config.js')
const { decideContinueFlag, CONFIG_DIR_SWITCH_REASON, configDirSwitchedSince, resolvedProjectsRoot } = await import('../web/channel-continue-policy.js')
const { latestSession } = await import('../claude-project-dir.js')

const SRC = readFileSync(join(__dirname, '..', 'web', 'agent-process.ts'), 'utf-8')
const FN = SRC.slice(SRC.indexOf('export async function startAgentProcess('))

const agentConfig = (name: string, raw: string) => {
  mkdirSync(join(tmpRoot, 'agents', name), { recursive: true })
  writeFileSync(join(tmpRoot, 'agents', name, 'agent-config.json'), raw)
}
const cfgPath = (name: string) => join(tmpRoot, 'agents', name, 'agent-config.json')

describe('latestSession', () => {
  it('missing dir -> null', () => {
    expect(latestSession(join(tmpRoot, 'nope'))).toBeNull()
  })
  it('only a memory/ folder and a .txt file -> null', () => {
    const d = join(tmpRoot, 'ls-none')
    mkdirSync(join(d, 'memory'), { recursive: true })
    writeFileSync(join(d, 'notes.txt'), 'x')
    expect(latestSession(d)).toBeNull()
  })
  it('the newer of two .jsonl files wins, with its id and mtimeMs', () => {
    const d = join(tmpRoot, 'ls-two')
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'zzz.jsonl'), '{}')
    writeFileSync(join(d, 'aaa.jsonl'), '{}')
    utimesSync(join(d, 'zzz.jsonl'), 1000, 1000)
    utimesSync(join(d, 'aaa.jsonl'), 2000, 2000)
    expect(latestSession(d)).toEqual({ id: 'aaa', mtimeMs: 2000 * 1000 })
  })
  it('a tie goes to the greater name', () => {
    const d = join(tmpRoot, 'ls-tie')
    mkdirSync(d, { recursive: true })
    for (const n of ['a.jsonl', 'b.jsonl']) { writeFileSync(join(d, n), '{}'); utimesSync(join(d, n), 1000, 1000) }
    expect(latestSession(d)?.id).toBe('b')
  })
  it('a directory named x.jsonl is ignored', () => {
    const d = join(tmpRoot, 'ls-dir')
    mkdirSync(join(d, 'x.jsonl'), { recursive: true })
    expect(latestSession(d)).toBeNull()
    writeFileSync(join(d, 'real.jsonl'), '{}')
    expect(latestSession(d)?.id).toBe('real')
  })
})

describe('readAgentProjectsRootLaunched / writeAgentProjectsRootLaunched', () => {
  it('missing, empty, wrong type or broken -> null', () => {
    expect(readAgentProjectsRootLaunched('no-such-agent')).toBeNull()
    agentConfig('empty', '{"projectsRootLaunched":""}')
    agentConfig('num', '{"projectsRootLaunched":5}')
    agentConfig('broken', '{not json')
    agentConfig('absent', '{}')
    for (const n of ['empty', 'num', 'broken', 'absent']) expect(readAgentProjectsRootLaunched(n)).toBeNull()
  })
  it('write then read returns the value and keeps other keys', () => {
    agentConfig('w', '{"model":"claude-opus-5"}')
    writeAgentProjectsRootLaunched('w', '/a/projects')
    expect(readAgentProjectsRootLaunched('w')).toBe('/a/projects')
    expect(JSON.parse(readFileSync(cfgPath('w'), 'utf-8'))).toEqual({ model: 'claude-opus-5', projectsRootLaunched: '/a/projects' })
  })
})

describe('decideContinueFlag: a config dir switch is a fresh start', () => {
  const base = {
    hasPriorSession: true, fresh: false, hasChannel: false, isMainAgent: false, provider: 'telegram',
    usesLaunchSecret: false, fleetTokenLaunch: true, useMcpJsonForChannel: false, installedCli: '2.1.326',
  }
  it('switched: no --continue for a channel-less and a resumable telegram agent', () => {
    expect(decideContinueFlag({ ...base, configDirSwitched: true })).toEqual({ useContinue: false, reason: CONFIG_DIR_SWITCH_REASON })
    expect(decideContinueFlag({ ...base, hasChannel: true, configDirSwitched: true })).toEqual({ useContinue: false, reason: CONFIG_DIR_SWITCH_REASON })
  })
  it('not switched or absent: both keep --continue', () => {
    expect(decideContinueFlag({ ...base, configDirSwitched: false }).useContinue).toBe(true)
    expect(decideContinueFlag({ ...base }).useContinue).toBe(true)
    expect(decideContinueFlag({ ...base, hasChannel: true, configDirSwitched: false }).useContinue).toBe(true)
    expect(decideContinueFlag({ ...base, hasChannel: true }).useContinue).toBe(true)
  })
})

describe('configDirSwitchedSince: only a recorded, different root is a switch', () => {
  it('no record is not a switch (first launch keeps today\'s decision); same root is not; another root is', () => {
    expect(configDirSwitchedSince(null, '/a/projects')).toBe(false)
    expect(configDirSwitchedSince('/a/projects', '/a/projects')).toBe(false)
    expect(configDirSwitchedSince('/a/projects', '/b/projects')).toBe(true)
  })
})

describe('configDirSwitchedSince: one folder through two paths is not a switch (#3411 review)', () => {
  // The legacy layout: <agent>/.claude-config/projects is a symlink to ~/.claude/projects, and the launch can land on
  // either path for the same agent (isolated dir, or the shared ~/.claude in a fallback branch).
  const shared = join(tmpRoot, 'home', '.claude', 'projects')
  const isolated = join(tmpRoot, 'agent-x', '.claude-config', 'projects')
  const other = join(tmpRoot, 'agent-y', '.claude-config', 'projects')
  mkdirSync(shared, { recursive: true })
  mkdirSync(join(tmpRoot, 'agent-x', '.claude-config'), { recursive: true })
  symlinkSync(shared, isolated)
  mkdirSync(other, { recursive: true })
  it('a root reached through a symlink to the recorded root is not a switch, in either direction', () => {
    expect(isolated).not.toBe(shared)
    expect(configDirSwitchedSince(shared, isolated)).toBe(false)
    expect(configDirSwitchedSince(isolated, shared)).toBe(false)
  })
  it('another real folder is still a switch, through the link too', () => {
    expect(configDirSwitchedSince(shared, other)).toBe(true)
    expect(configDirSwitchedSince(isolated, other)).toBe(true)
  })
  it('a root that does not resolve yet is compared as the string', () => {
    const missing = join(tmpRoot, 'not-yet', 'projects')
    expect(resolvedProjectsRoot(missing)).toBe(missing)
    expect(configDirSwitchedSince(missing, missing)).toBe(false)
    expect(configDirSwitchedSince(missing, join(tmpRoot, 'not-yet-2', 'projects'))).toBe(true)
  })
  it('resolvedProjectsRoot gives the link target for the link', () => {
    expect(resolvedProjectsRoot(isolated)).toBe(realpathSync(shared))
  })
})

describe('startAgentProcess source', () => {
  const call = FN.indexOf('const continueDecision = decideContinueFlag({')
  it('configDirSwitched is computed after hasPriorSession and before the decision', () => {
    const prior = FN.indexOf('const hasPriorSession = projectDirHasSession(')
    const sw = FN.indexOf('const configDirSwitched = ')
    expect(prior).toBeGreaterThan(-1)
    expect(sw).toBeGreaterThan(prior)
    expect(sw).toBeLessThan(call)
    expect(FN).toContain('const launchedProjectsRoot = readAgentProjectsRootLaunched(name)')
    expect(FN).toContain('const configDirSwitched = configDirSwitchedSince(launchedProjectsRoot, projectsRoot)')
  })
  it('configDirSwitched, is inside the decision call', () => {
    const body = FN.slice(call, FN.indexOf('\n    })', call))
    expect(body).toMatch(/^\s+configDirSwitched,$/m)
  })
  it('both resume logs carry transcript and configDirSwitched', () => {
    for (const msg of ["'channel agent resume decision'", "'agent resume decision'"]) {
      const end = FN.indexOf(msg)
      expect(end).toBeGreaterThan(-1)
      const line = FN.slice(FN.lastIndexOf('logger.info(', end), end)
      expect(line).toContain('transcript:')
      expect(line).toContain('configDirSwitched')
    }
  })
  it('the channel-less condition includes CONFIG_DIR_SWITCH_REASON', () => {
    expect(FN).toContain('continueDecision.reason === CONFIG_DIR_SWITCH_REASON')
  })
  it('the root is recorded after the session started', () => {
    const start = FN.indexOf("runTmux(startTarget, ['new-session', '-d', '-s', session, buildLaunchCmd(dir)]")
    const rec = FN.indexOf('writeAgentProjectsRootLaunched(name, resolvedProjectsRoot(projectsRoot))')
    expect(start).toBeGreaterThan(-1)
    expect(rec).toBeGreaterThan(start)
  })
})
