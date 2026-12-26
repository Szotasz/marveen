import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, lstatSync, statSync, chmodSync, symlinkSync, linkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import type { RouteContext } from '../web/routes/types.js'

// AGENTCFGLINKB1224: the launch steps after provisioning keep to a per-user agent's own regular files too.
let SANDBOX = ''
let RUN_AS: string | null = 'svc-user'
let SAVED: boolean[] = []
vi.mock('node:os', async (orig) => {
  const actual = await orig<typeof import('node:os')>()
  return { ...actual, homedir: () => join(SANDBOX, 'home') }
})
vi.mock('../web/agent-config.js', async (orig) => {
  const actual = await orig<typeof import('../web/agent-config.js')>()
  return {
    ...actual,
    agentDir: (name: string) => join(SANDBOX, 'agents', name),
    agentConfigRoot: (name: string) => join(SANDBOX, 'agents', name),
    isKnownAgent: () => true,
    readAgentRunAsUser: () => RUN_AS,
    writeAgentCodeMode: (_name: string, on: boolean) => { SAVED.push(on) },
  }
})
// The marker lives in the install's own store: not written from here.
vi.mock('../web/code-mode-caveats.js', async (orig) => {
  const actual = await orig<typeof import('../web/code-mode-caveats.js')>()
  return { ...actual, syncCodeModeMarker: () => {} }
})
vi.mock('../web/claude-plans.js', async (orig) => {
  const actual = await orig<typeof import('../web/claude-plans.js')>()
  return { ...actual, resolveAgentConfigDir: () => ({ configDir: null, planUnresolved: false }) }
})

const {
  stripHookKeysFromOwnConfigDir, stampProjectTrustForDir, stampFableOverageConsent, stampCustomApiKeyApproval, sharedEnvAuthKeysCopiedTo,
} = await import('../web/agent-process.js')
const { setCodeModeCaveats, CODE_MODE_CAVEAT_KEYS } = await import('../web/code-mode-caveats.js')
const { tryHandleAgents } = await import('../web/routes/agents.js')

const AGENT = 'svc', MARK = 'only-in-the-other-file'
const cfg = () => join(SANDBOX, 'agents', AGENT, '.claude-config')
const dot = () => join(cfg(), '.claude.json')
const target = () => join(SANDBOX, 'other.json')
/** The owner's Code Mode switch going off on the dashboard: the status the route answers with. */
async function switchCodeModeOff(): Promise<number> {
  const req = Object.assign(new EventEmitter(), { headers: {} })
  let status = 0
  const res = { writeHead(s: number) { status = s; return res }, end() {}, setHeader() {} }
  const url = new URL(`http://localhost/api/agents/${AGENT}`)
  process.nextTick(() => { req.emit('data', Buffer.from('{"codeMode":false}')); req.emit('end') })
  await tryHandleAgents({ req, res, path: url.pathname, method: 'PUT', url, auth: { kind: 'session' } } as unknown as RouteContext, SANDBOX)
  return status
}
const quiet = (run: () => unknown) => { try { run() } catch { /* a refusal is fine: the callers catch it */ } }

/** Each step that reads .claude.json and writes it back, as the launch calls it. */
const STAMPS: Array<[string, (perUser: boolean) => unknown]> = [
  ['project trust', (u) => stampProjectTrustForDir(dot(), join(SANDBOX, 'agents', AGENT), null, u)],
  ['overage consent', (u) => stampFableOverageConsent(dot(), u)],
  ['API key approval', (u) => stampCustomApiKeyApproval(dot(), 'k'.repeat(30), u)],
  ['Code Mode caveats', (u) => setCodeModeCaveats(dot(), true, { groupShared: u })],
]
const CONTENT = JSON.stringify({ [MARK]: 1, oauthAccount: { organizationUuid: 'o' } })

beforeEach(() => {
  SANDBOX = mkdtempSync(join(tmpdir(), 'cfglinkb-'))
  RUN_AS = 'svc-user'
  SAVED = []
  mkdirSync(join(SANDBOX, 'home', '.claude'), { recursive: true })
  mkdirSync(cfg(), { recursive: true })
  chmodSync(cfg(), 0o770)
})
afterEach(() => { rmSync(SANDBOX, { recursive: true, force: true }) })

describe('the launch steps on a per-user agent config dir (AGENTCFGLINKB1224)', () => {
  for (const [kind, place] of [['link', symlinkSync], ['second name', linkSync]] as const) {
    it.each(STAMPS)(`%s: another file behind a ${kind} is not copied into the agent's dir, and stays as it was`, (_n, step) => {
      writeFileSync(target(), CONTENT)
      place(target(), dot())
      quiet(() => step(true))
      expect(readFileSync(target(), 'utf-8')).toBe(CONTENT)
      const own = existsSync(dot()) && lstatSync(dot()).isFile() && lstatSync(dot()).nlink === 1
      expect(own && readFileSync(dot(), 'utf-8').includes(MARK)).toBe(false)
    })
  }

  it.each(STAMPS)('%s: the agent\'s own file is stamped as before', (_n, step) => {
    writeFileSync(dot(), CONTENT)
    step(true)
    const now = readFileSync(dot(), 'utf-8')
    expect(now).toContain(MARK)
    expect(now).not.toBe(CONTENT)
  })

  it.each(STAMPS)('%s: a same-user agent\'s linked file is read as before', (_n, step) => {
    writeFileSync(target(), CONTENT)
    symlinkSync(target(), dot())
    step(false)
    expect(lstatSync(dot()).isFile()).toBe(true)
    expect(readFileSync(dot(), 'utf-8')).toContain(MARK)
  })

  it('hook strip: a linked settings.json is dropped, not copied', () => {
    writeFileSync(target(), JSON.stringify({ [MARK]: 1, hooks: {} }))
    symlinkSync(target(), join(cfg(), 'settings.json'))
    expect(stripHookKeysFromOwnConfigDir(AGENT, cfg())).toBe(false)
    expect(existsSync(join(cfg(), 'settings.json'))).toBe(false)
    expect(readFileSync(target(), 'utf-8')).toContain('hooks')
  })

  it('hook strip: a settings.json that is a second name of another file is left alone', () => {
    const text = JSON.stringify({ [MARK]: 1, hooks: {} })
    writeFileSync(target(), text)
    linkSync(target(), join(cfg(), 'settings.json'))
    expect(stripHookKeysFromOwnConfigDir(AGENT, cfg())).toBe(false)
    expect(readFileSync(target(), 'utf-8')).toBe(text)
    expect(lstatSync(join(cfg(), 'settings.json')).nlink).toBe(2)
  })

  it('hook strip: a config dir that is itself a link is dropped, and the folder behind it is not written', () => {
    const other = join(SANDBOX, 'other-dir')
    mkdirSync(other)
    writeFileSync(join(other, 'settings.json'), JSON.stringify({ hooks: {} }))
    rmSync(cfg(), { recursive: true })
    symlinkSync(other, cfg())
    expect(stripHookKeysFromOwnConfigDir(AGENT, cfg())).toBe(false)
    expect(readFileSync(join(other, 'settings.json'), 'utf-8')).toContain('hooks')
  })

  it.each([['a per-user agent: the link goes, the configured dir stays as it was', 'svc-user'], ['a same-user agent: as before', null]] as const)(
    'hook strip: the own dir is a link to another configured dir, %s', (_n, runAs) => {
      RUN_AS = runAs
      const configured = join(SANDBOX, 'configured')
      const text = JSON.stringify({ [MARK]: 1, hooks: {}, disableAllHooks: true })
      mkdirSync(configured)
      writeFileSync(join(configured, 'settings.json'), text)
      rmSync(cfg(), { recursive: true })
      symlinkSync(configured, cfg())
      expect(stripHookKeysFromOwnConfigDir(AGENT, configured)).toBe(runAs === null)
      expect(readFileSync(join(configured, 'settings.json'), 'utf-8') === text).toBe(runAs !== null)
      expect(lstatSync(cfg(), { throwIfNoEntry: false })?.isSymbolicLink() ?? false).toBe(runAs === null)
    })

  it('hook strip: a same-user agent\'s linked settings.json is still handled', () => {
    RUN_AS = null
    writeFileSync(target(), JSON.stringify({ [MARK]: 1, hooks: {} }))
    symlinkSync(target(), join(cfg(), 'settings.json'))
    expect(stripHookKeysFromOwnConfigDir(AGENT, cfg())).toBe(true)
    expect(JSON.parse(readFileSync(join(cfg(), 'settings.json'), 'utf-8'))).toEqual({ [MARK]: 1 })
  })

  it.each(['config dir', '.claude.json'])('the dashboard Code Mode switch: a linked %s is dropped, the file behind it stays, the switch is saved', async (which) => {
    const other = join(SANDBOX, 'other')
    mkdirSync(other)
    const behind = join(other, '.claude.json')
    const content = JSON.stringify({ [MARK]: 1, ...Object.fromEntries(CODE_MODE_CAVEAT_KEYS.map((k) => [k, true])) })
    writeFileSync(behind, content, { mode: 0o600 })
    if (which === 'config dir') {
      rmSync(cfg(), { recursive: true })
      symlinkSync(other, cfg())
    } else symlinkSync(behind, dot())
    expect(await switchCodeModeOff()).toBe(200)
    expect(SAVED).toEqual([false])
    expect(readFileSync(behind, 'utf-8')).toBe(content)
    expect(statSync(behind).mode & 0o777).toBe(0o600)
    expect(lstatSync(which === 'config dir' ? cfg() : dot(), { throwIfNoEntry: false })).toBeUndefined()
  })

  it('the copied-key warning does not look through a link', () => {
    const env = JSON.stringify({ env: { ANTHROPIC_API_KEY: 'x' } })
    writeFileSync(join(SANDBOX, 'home', '.claude', 'settings.json'), env)
    writeFileSync(target(), env)
    symlinkSync(target(), join(cfg(), 'settings.json'))
    expect(sharedEnvAuthKeysCopiedTo(AGENT)).toEqual([])
    RUN_AS = null
    expect(sharedEnvAuthKeysCopiedTo(AGENT)).toEqual(['ANTHROPIC_API_KEY'])
  })

  it('startAgentProcess tells every stamp that the config dir is a per-user agent\'s', () => {
    const source = readFileSync(new URL('../web/agent-process.ts', import.meta.url), 'utf-8')
    expect(source).toContain('const perUserConfig = claudeConfigDir !== null && readAgentRunAsUser(name) != null')
    expect(source).toContain('const perUserOwnDir = isPerUserOwnConfigDir(name, claudeConfigDir)')
    expect(source).toContain('      dir,\n      undefined,\n      perUserConfig,\n      perUserOwnDir,\n    )')
    expect(source).toMatch(/stampFableOverageConsent\(\n[^\n]+\n      perUserConfig,\n      perUserOwnDir,\n    \)/)
    expect(source).toContain('        customApiKeyForApproval,\n        perUserConfig,\n        perUserOwnDir,\n      )')
    expect(source).toContain('stampCustomApiKeyApproval(target, stampKey, perUserConfig, perUserOwnDir)')
  })
})
