// The Gromzo list's mainLogin: which Claude sign-in the main agent starts with the next time. Real files in a sandbox
// project; the vault is a fake that fails the test when it is asked.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const h = vi.hoisted(() => ({ root: '', vaultAsked: 0, warned: 0, settingsThrow: false, settings: {} as Record<string, string> }))
vi.mock('../config.js', async (orig) => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  h.root = fs.mkdtempSync(path.join(os.tmpdir(), 'mainlogin-'))
  return { ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: h.root, STORE_DIR: path.join(h.root, 'store') }
})
vi.mock('../settings-store.js', async (orig) => {
  const actual = await orig<typeof import('../settings-store.js')>()
  return {
    ...actual,
    getEffectiveSettingValue: (key: string) => h.settings[key] ?? '',
    getOverridesFileState: () => { if (h.settingsThrow) throw new Error('unexpected'); return actual.getOverridesFileState() },
  }
})
vi.mock('../web/vault.js', async (orig) => ({
  ...(await orig<typeof import('../web/vault.js')>()),
  getSecret: () => { h.vaultAsked++; throw new Error('the vault must not be asked') },
}))
vi.mock('../logger.js', () => {
  const noop = () => {}
  const l: Record<string, unknown> = { info: noop, warn: () => { h.warned++ }, error: noop, debug: noop, trace: noop, fatal: noop }
  l.child = () => l
  return { logger: l }
})

const { mainLoginNow } = await import('../web/main-login.js')
const { MAIN_AGENT_ID } = await import('../config.js')
const { agentDir } = await import('../web/agent-config.js')
const { CLAUDE_PLANS_PATH, tokenSecretIdFor } = await import('../web/claude-plans.js')
const { CLAUDE_PLANS_STATE_PATH } = await import('../web/claude-plans-state.js')

const ENV = join(h.root, '.env')
const TOKEN = join(h.root, 'store', '.claude-oauth-token')
const OVERRIDES = join(h.root, 'store', 'config-overrides.json')
const LAUNCHED = join(h.root, 'store', '.main-auth-launched')
const AGENT = join(agentDir(MAIN_AGENT_ID), 'agent-config.json')
const OWN_DIR = mkdtempSync(join(tmpdir(), 'mainlogin-own-'))
const FILES = [ENV, TOKEN, OVERRIDES, LAUNCHED, AGENT, CLAUDE_PLANS_PATH, CLAUDE_PLANS_STATE_PATH]

/** Two registered plans, `active` the main agent's. */
const plans = (active: string | null) => {
  writeFileSync(CLAUDE_PLANS_PATH, JSON.stringify([
    { id: 'dirplan', label: 'Dir', planType: 'personal', channelsAllowed: true, configDir: OWN_DIR },
    { id: 'tokenplan', label: 'Token', planType: 'personal', channelsAllowed: true, tokenSecretId: tokenSecretIdFor('tokenplan') },
  ]))
  writeFileSync(CLAUDE_PLANS_STATE_PATH, JSON.stringify({ activePlanByAgent: active ? { [MAIN_AGENT_ID]: active } : {}, plans: {} }))
}
const agent = (config: object) => writeFileSync(AGENT, JSON.stringify(config))
const onPlatform = <T>(platform: string, fn: () => T): T => {
  const was = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...was, value: platform })
  try { return fn() } finally { Object.defineProperty(process, 'platform', was) }
}

beforeEach(() => {
  expect(h.root).toContain('mainlogin-')
  for (const f of FILES) { expect(f.startsWith(h.root), f).toBe(true); rmSync(f, { recursive: true, force: true }) }
  mkdirSync(join(h.root, 'store'), { recursive: true })
  mkdirSync(agentDir(MAIN_AGENT_ID), { recursive: true })
  rmSync(join(OWN_DIR, '.credentials.json'), { force: true })
  h.settings = {}
  h.settingsThrow = false
  h.vaultAsked = 0
  h.warned = 0
  writeFileSync(TOKEN, 'test-token-not-real\n')
})
afterAll(() => {
  rmSync(h.root, { recursive: true, force: true })
  rmSync(OWN_DIR, { recursive: true, force: true })
})

describe('mainLoginNow: the common sign-in', () => {
  it('the shared root, with a stored token and with nothing stored yet', () => {
    expect(mainLoginNow()).toBe('shared')
    rmSync(TOKEN)
    expect(mainLoginNow()).toBe('shared')
  })
  it('the isolated folder with the common token', () => {
    h.settings.MAIN_AGENT_ISOLATED_CONFIG = '1'
    expect(mainLoginNow()).toBe('shared')
    plans(null)
    expect(mainLoginNow()).toBe('shared')
  })
  it('an active plan counts only while the launch uses it (isolation on)', () => {
    plans('tokenplan')
    expect(mainLoginNow()).toBe('shared')
  })
  it('a config folder the launch does not use (missing, not valid) is the shared root, without a log line per poll', () => {
    for (const dir of [join(h.root, 'no-such-folder'), "/tmp/it's"]) {
      h.settings.MAIN_AGENT_CONFIG_DIR = dir
      expect(mainLoginNow(), dir).toBe('shared')
    }
    expect(h.warned).toBe(0)
  })
  it('a key in .env beside the stored token is not used', () => {
    writeFileSync(ENV, 'ANTHROPIC_API_KEY=test-key-not-real\n')
    expect(mainLoginNow()).toBe('shared')
  })
})

describe('mainLoginNow: a sign-in of its own', () => {
  it('its own config folder, also while a plan is active', () => {
    writeFileSync(join(OWN_DIR, '.credentials.json'), '{}')
    h.settings.MAIN_AGENT_CONFIG_DIR = OWN_DIR
    expect(mainLoginNow()).toBe('own')
    h.settings.MAIN_AGENT_ISOLATED_CONFIG = '1'
    plans('tokenplan')
    expect(mainLoginNow()).toBe('own')
  })
  it('a config folder with no sign-in in it is "unknown": the launch paths treat it differently', () => {
    h.settings.MAIN_AGENT_CONFIG_DIR = OWN_DIR
    expect(onPlatform('linux', mainLoginNow)).toBe('unknown')
    // macOS keeps the sign-in in the Keychain: the folder shows nothing, so it stays the folder's own.
    expect(onPlatform('darwin', mainLoginNow)).toBe('own')
  })
  it.each(['dirplan', 'tokenplan'])('a separate Claude plan: %s', (active) => {
    h.settings.MAIN_AGENT_ISOLATED_CONFIG = '1'
    plans(active)
    expect(mainLoginNow()).toBe('own')
  })
  it('another provider', () => {
    agent({ customProvider: 'my-provider' })
    expect(mainLoginNow()).toBe('own')
  })
  it('API key mode with the key in .env, and an install that has only a key', () => {
    writeFileSync(ENV, 'ANTHROPIC_API_KEY=test-key-not-real\n')
    agent({ authMode: 'api' })
    expect(mainLoginNow()).toBe('own')
    agent({})
    rmSync(TOKEN)
    expect(mainLoginNow()).toBe('own')
  })
  it('API key mode with the key in the vault: the last launch tells; without it "unknown"', () => {
    agent({ authMode: 'api' })
    expect(mainLoginNow()).toBe('unknown')
    writeFileSync(LAUNCHED, JSON.stringify({ configured: 'api', effective: 'subscription', conflict: 'no-key' }))
    expect(mainLoginNow()).toBe('unknown')
    writeFileSync(LAUNCHED, JSON.stringify({ configured: 'api', effective: 'api', conflict: null }))
    expect(mainLoginNow()).toBe('own')
    // Back in shared mode the last launch on a key says nothing about the next one.
    agent({})
    expect(mainLoginNow()).toBe('shared')
  })
})

describe('mainLoginNow: what cannot be read is "unknown", never "shared"', () => {
  // A folder in the file's place: there, and not readable as a file, for root too.
  it.each([
    ['.env', ENV], ['the token file', TOKEN], ['the overrides', OVERRIDES], ['the agent config', AGENT],
    ['the plans', CLAUDE_PLANS_PATH], ['the plan state', CLAUDE_PLANS_STATE_PATH],
  ])('%s is unreadable', (_what, file) => {
    rmSync(file, { force: true })
    mkdirSync(file)
    expect(mainLoginNow()).toBe('unknown')
  })
  it.each([
    ['the overrides', OVERRIDES], ['the agent config', AGENT], ['the plans', CLAUDE_PLANS_PATH], ['the plan state', CLAUDE_PLANS_STATE_PATH],
  ])('%s is not JSON', (_what, file) => {
    writeFileSync(file, '{"half": ')
    expect(mainLoginNow()).toBe('unknown')
  })
  it('an unexpected error is "unknown" too, and does not reach the list', () => {
    h.settingsThrow = true
    expect(mainLoginNow()).toBe('unknown')
  })
})

describe('mainLoginNow: a polled reader', () => {
  it('asks no vault, and creates, changes and removes nothing', () => {
    writeFileSync(join(OWN_DIR, '.credentials.json'), '{}')
    const snapshot = () => (readdirSync(h.root, { recursive: true }) as string[]).sort().map((p) => {
      const s = statSync(join(h.root, p))
      return [p, s.isFile() ? readFileSync(join(h.root, p), 'utf8') : 'dir', s.mode, s.mtimeMs]
    })
    chmodSync(TOKEN, 0o600)
    const states: Array<[string, () => void]> = [
      ['shared', () => {}],
      ['isolated', () => { h.settings.MAIN_AGENT_ISOLATED_CONFIG = '1' }],
      ['token plan', () => { plans('tokenplan') }],
      ['own plan folder', () => { plans('dirplan') }],
      ['own folder', () => { h.settings.MAIN_AGENT_CONFIG_DIR = OWN_DIR }],
      ['API key', () => { h.settings = {}; agent({ authMode: 'api' }) }],
    ]
    for (const [name, set] of states) {
      set()
      const before = snapshot()
      mainLoginNow()
      expect(snapshot(), name).toEqual(before)
    }
    expect(existsSync(join(h.root, '.channels-config'))).toBe(false)
    expect(h.vaultAsked).toBe(0)
  })
})
