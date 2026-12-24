import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, lstatSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// ISOCLAUDEJSONKEEP1223: the isolated-config provisioner must never replace an
// agent's own .claude.json with a symlink to the shared ~/.claude/.claude.json.
// Measured 2026-12-23: a main agent logged in with its own account (oauthAccount in
// <cfg>/.claude.json) lost the login at a dashboard restart, 68 keys -> 19. Setup
// mirrors main-agent-isolated-config.test.ts (single fixed sandbox, mocked config).
const SANDBOX = mkdtempSync(join(tmpdir(), 'isokeepcj-'))
const PROJECT = join(SANDBOX, 'project')
const STORE = join(PROJECT, 'store')
const HOME = join(SANDBOX, 'home')
const CFG = join(PROJECT, '.channels-config')
const OWN = join(CFG, '.claude.json')
const SHARED_DIR_FILE = join(HOME, '.claude', '.claude.json')
const HOME_FILE = join(HOME, '.claude.json')

vi.mock('node:os', async (orig) => {
  const actual = await orig<typeof import('node:os')>()
  return { ...actual, homedir: () => HOME }
})
vi.mock('../settings-store.js', async (orig) => {
  const actual = await orig<typeof import('../settings-store.js')>()
  return {
    ...actual,
    getEffectiveSettingValue: (key: string) =>
      key === 'MAIN_AGENT_ISOLATED_CONFIG' ? '1' : actual.getEffectiveSettingValue(key),
  }
})
vi.mock('../config.js', async (orig) => {
  const actual = await orig<typeof import('../config.js')>()
  return { ...actual, PROJECT_ROOT: PROJECT, STORE_DIR: STORE }
})

const { ensureMainAgentIsolatedConfigDir } = await import('../web/agent-process.js')

const read = (p: string) => JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>
const OWN_STATE: Record<string, unknown> = {
  hasCompletedOnboarding: true, numStartups: 42, userID: 'own',
  oauthAccount: { emailAddress: 'own@example.com' }, projects: { '/x': { hasTrustDialogAccepted: true } },
}
for (let i = 0; i < 40; i++) OWN_STATE['cache' + i] = i

beforeEach(() => {
  rmSync(PROJECT, { recursive: true, force: true })
  rmSync(HOME, { recursive: true, force: true })
  mkdirSync(STORE, { recursive: true })
  mkdirSync(join(HOME, '.claude'), { recursive: true })
  writeFileSync(join(HOME, '.claude', 'settings.json'), '{}')
  writeFileSync(join(STORE, '.claude-oauth-token'), 'sk-ant-oat01-fake\n')
  writeFileSync(SHARED_DIR_FILE, JSON.stringify({ userID: 'shared-dir', hasCompletedOnboarding: true, migrationVersion: 15 }))
  writeFileSync(HOME_FILE, JSON.stringify({ userID: 'home', hasCompletedOnboarding: true, numStartups: 7 }))
})
afterAll(() => { rmSync(SANDBOX, { recursive: true, force: true }) })

describe('isolated config keeps the agent own .claude.json (ISOCLAUDEJSONKEEP1223)', () => {
  it('an existing real .claude.json survives provisioning byte-for-byte in content, still a real file', () => {
    mkdirSync(CFG, { recursive: true })
    writeFileSync(OWN, JSON.stringify(OWN_STATE))
    expect(ensureMainAgentIsolatedConfigDir(undefined, 'darwin')).toBe(CFG)
    expect(lstatSync(OWN).isSymbolicLink()).toBe(false)
    const after = read(OWN)
    expect(after.oauthAccount).toEqual(OWN_STATE.oauthAccount)
    expect(after.userID).toBe('own')
    expect(Object.keys(after).length).toBeGreaterThanOrEqual(Object.keys(OWN_STATE).length)
  })

  it('a second provisioning (every spawn) still leaves it alone', () => {
    mkdirSync(CFG, { recursive: true })
    writeFileSync(OWN, JSON.stringify(OWN_STATE))
    ensureMainAgentIsolatedConfigDir(undefined, 'darwin')
    ensureMainAgentIsolatedConfigDir(undefined, 'darwin')
    expect(lstatSync(OWN).isSymbolicLink()).toBe(false)
    expect(read(OWN).oauthAccount).toEqual(OWN_STATE.oauthAccount)
  })

  it('the shared ~/.claude/.claude.json is never written', () => {
    mkdirSync(CFG, { recursive: true })
    writeFileSync(OWN, JSON.stringify(OWN_STATE))
    const before = readFileSync(SHARED_DIR_FILE, 'utf-8')
    ensureMainAgentIsolatedConfigDir(undefined, 'darwin')
    expect(readFileSync(SHARED_DIR_FILE, 'utf-8')).toBe(before)
  })

  it('a fresh dir is seeded from a COPY of ~/.claude.json, as a real file', () => {
    expect(ensureMainAgentIsolatedConfigDir(undefined, 'darwin')).toBe(CFG)
    expect(lstatSync(OWN).isSymbolicLink()).toBe(false)
    expect(read(OWN).userID).toBe('home')
    expect(read(OWN).hasCompletedOnboarding).toBe(true)
  })

  it('an old symlink to the shared file is healed into a real file with the same content', () => {
    mkdirSync(CFG, { recursive: true })
    symlinkSync(SHARED_DIR_FILE, OWN)
    ensureMainAgentIsolatedConfigDir(undefined, 'darwin')
    expect(lstatSync(OWN).isSymbolicLink()).toBe(false)
    expect(read(OWN).userID).toBe('shared-dir')
    expect(read(OWN).hasCompletedOnboarding).toBe(true)
    writeFileSync(OWN, JSON.stringify({ ...read(OWN), numStartups: 99 }))
    expect(read(SHARED_DIR_FILE).numStartups).toBeUndefined()
  })

  it('a dangling old symlink is removed and the dir is seeded fresh', () => {
    mkdirSync(CFG, { recursive: true })
    symlinkSync(join(HOME, '.claude', 'nincs.json'), OWN)
    ensureMainAgentIsolatedConfigDir(undefined, 'darwin')
    expect(lstatSync(OWN).isSymbolicLink()).toBe(false)
    expect(read(OWN).userID).toBe('home')
  })
})
