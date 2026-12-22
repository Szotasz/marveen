// AGENTTOKENS1104: the token step on the real start path (startAgentProcess, both engines): a listed agent that cannot
// have its own token does not start, and the launch command names the token file. tmux and the Codex launcher are stubs.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { seedAgentConfig } from './helpers/engine-boundary-seed.js'

const { sandbox, settings, calls } = await vi.hoisted(async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path')
  return {
    sandbox: fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tokens-for-launch-')),
    settings: { fleet: '0', list: '' },
    calls: [] as { file: string; args: string[] }[],
  }
})
vi.mock('../config.js', async original => ({
  ...await original<typeof import('../config.js')>(),
  get PROJECT_ROOT() { return sandbox },
  get STORE_DIR() { return join(sandbox, 'store') },
  CHANNEL_PROVIDER: 'telegram',
}))
vi.mock('../settings-store.js', async original => {
  const real = await original<typeof import('../settings-store.js')>()
  return {
    ...real,
    getEffectiveSettingValue: (key: string) =>
      key === 'AGENT_TOKENS' ? settings.fleet : key === 'AGENT_TOKENS_FOR' ? settings.list : real.getEffectiveSettingValue(key),
  }
})
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFileSync: vi.fn((file: string, args: readonly string[] = []) => {
    calls.push({ file, args: [...args] })
    return file === 'bash' ? 'exec codex\n' : ''
  }),
  spawn: vi.fn(() => { throw new Error('no process is started here') }),
}))
vi.mock('../platform.js', async original => ({
  ...await original<typeof import('../platform.js')>(),
  makeLazyBinResolver: (name: string) => () => name,
}))
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(), homedir: () => join(sandbox, 'home'),
}))
vi.mock('../web/agent-scaffold.js', async original => ({
  ...await original<typeof import('../web/agent-scaffold.js')>(), scaffoldAgentDir: vi.fn(), writeAgentSettingsFromProfile: vi.fn(),
}))
vi.mock('../web/hostinger-router.js', async original => ({
  ...await original<typeof import('../web/hostinger-router.js')>(), subAgentClaudeAuthMissing: vi.fn(() => false),
}))
vi.mock('../web/requeue-notice.js', () => ({ requeueAbandonedAndNotify: vi.fn() }))
vi.mock('../notify.js', () => ({ notifyChannel: vi.fn(), notifyTelegram: vi.fn() }))

const { agentDir } = await import('../web/agent-config.js')
const { agentTokenPath, loadAgentTokens } = await import('../web/agent-tokens.js')
const { startAgentProcess } = await import('../web/agent-process.js')
const { scaffoldAgentDir } = await import('../web/agent-scaffold.js')
const { subAgentClaudeAuthMissing } = await import('../web/hostinger-router.js')

const NAME = 'alfa'
const dir = agentDir(NAME)
const sessions = () => calls.filter(c => c.file === 'tmux' && c.args.includes('new-session'))
const sessionText = () => sessions()[0].args.join(' ')

function agent(config: Record<string, unknown>) {
  const codexConfigDir = join(sandbox, 'codex-home')
  mkdirSync(codexConfigDir, { recursive: true })
  writeFileSync(join(codexConfigDir, 'auth.json'), '')
  seedAgentConfig(dir, NAME, join(sandbox, 'store'), config.engine === 'codex' ? { codexConfigDir, codexSandbox: 'full-access', ...config } : config)
  writeFileSync(join(dir, 'CLAUDE.md'), '# alfa\n')
}
// CLAUDE.md is a link to a file that names the shared token: it is not rewritten through the link, so the start is refused.
function linkedClaudeMd() {
  const target = join(sandbox, 'store', 'linked.md')
  writeFileSync(target, `token: ${join(sandbox, 'store', '.dashboard-token')}\n`)
  rmSync(join(dir, 'CLAUDE.md'))
  symlinkSync(target, join(dir, 'CLAUDE.md'))
}

beforeEach(() => {
  calls.length = 0
  settings.fleet = '0'; settings.list = ''
  rmSync(join(sandbox, 'agents'), { recursive: true, force: true })
  rmSync(join(sandbox, 'store'), { recursive: true, force: true })
  mkdirSync(join(sandbox, 'store'), { recursive: true }); mkdirSync(join(sandbox, 'home'), { recursive: true })
  writeFileSync(join(sandbox, 'store', '.dashboard-token'), 'test-not-a-token\n')
})
afterAll(() => rmSync(sandbox, { recursive: true, force: true }))

describe('a listed agent that cannot have its own token does not start', () => {
  it.each([['codex', { engine: 'codex' }], ['claude', {}]])('%s: the start names the token, and no session is made', async (_engine, config) => {
    agent(config)
    linkedClaudeMd()
    settings.list = NAME
    const r = await startAgentProcess(NAME)
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/^agent token: CLAUDE\.md still names/) })
    expect(sessions()).toEqual([])
  })

  it('on another host: refused, with the reason', async () => {
    agent({ remoteHost: 'devbox', remoteWorkdir: '/srv/alfa' })
    settings.list = NAME
    expect(await startAgentProcess(NAME)).toEqual({ ok: false, error: 'agent token: a remote agent cannot have its own token; take it off AGENT_TOKENS_FOR' })
    expect(calls.filter(c => c.args.join(' ').includes('devbox'))).toEqual([])
  })
})

describe('the launch command of a listed agent', () => {
  it.each([['codex', { engine: 'codex' }, scaffoldAgentDir], ['claude', {}, subAgentClaudeAuthMissing]])('%s: names the path the token step checked, also when the file is not valid a moment later', async (_engine, config, laterStep) => {
    agent(config)
    settings.list = NAME
    vi.mocked(laterStep).mockImplementationOnce((() => { writeFileSync(agentTokenPath(NAME), '') }) as never)
    expect(await startAgentProcess(NAME)).toMatchObject({ ok: true })
    expect(laterStep).toHaveBeenCalled()
    expect(sessionText()).toContain(`export MARVEEN_TOKEN_FILE='${agentTokenPath(NAME)}' && `)
    expect(sessionText()).not.toContain('unset MARVEEN_TOKEN_FILE')
  })
})

describe('the Codex launch command', () => {
  it('listed: names the own token file', async () => {
    agent({ engine: 'codex' })
    settings.list = NAME
    expect(await startAgentProcess(NAME)).toMatchObject({ ok: true })
    expect(loadAgentTokens().has(NAME)).toBe(true)
    expect(sessionText()).toContain(`export MARVEEN_TOKEN_FILE='${agentTokenPath(NAME)}' && exec codex`)
  })
  it('somebody else listed: an inherited name is dropped', async () => {
    agent({ engine: 'codex' })
    settings.list = 'beta'
    expect(await startAgentProcess(NAME)).toMatchObject({ ok: true })
    expect(existsSync(agentTokenPath(NAME))).toBe(false)
    expect(sessionText()).toContain('unset MARVEEN_TOKEN_FILE && exec codex')
  })
  it('AGENT_TOKENS for the fleet, or nothing: the command is what it was', async () => {
    for (const fleet of ['1', '0']) {
      calls.length = 0
      agent({ engine: 'codex' })
      settings.fleet = fleet
      expect(await startAgentProcess(NAME)).toMatchObject({ ok: true })
      expect(sessionText()).not.toContain('MARVEEN_TOKEN_FILE')
    }
  })
})
