import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// TRUSTPROVISION929: the provisioner keeps the folder-trust consent of the agent's cwd on every provision.
// The subject is the MAIN agent: a sub-agent's launch stamps the trust itself (stampProjectTrustForDir), the main agent
// comes up via channels.sh and only passes the provisioner. Same mocking as main-agent-isolated-config.test.ts (one
// fixed sandbox: PROJECT_ROOT/STORE_DIR are baked in at import).
const SANDBOX = mkdtempSync(join(tmpdir(), 'trustprov-'))
const PROJECT = join(SANDBOX, 'project')
const STORE = join(PROJECT, 'store')
const HOME = join(SANDBOX, 'home')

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
vi.mock('../web/agent-config.js', async (orig) => {
  const actual = await orig<typeof import('../web/agent-config.js')>()
  return { ...actual, agentDir: (name: string) => join(SANDBOX, 'agents', name) }
})

const { ensureMainAgentIsolatedConfigDir, ensureIsolatedChannelConfigDir, applyProjectTrustConsent } = await import('../web/agent-process.js')

type Json = Record<string, any>
const readJson = (p: string): Json => JSON.parse(readFileSync(p, 'utf-8'))
const trustFor = (cfg: Json, dir: string): unknown => cfg.projects?.[dir]?.hasTrustDialogAccepted

beforeEach(() => {
  for (const d of [PROJECT, HOME, join(SANDBOX, 'agents')]) rmSync(d, { recursive: true, force: true })
  mkdirSync(STORE, { recursive: true })
  mkdirSync(join(HOME, '.claude'), { recursive: true })
  writeFileSync(join(HOME, '.claude', 'settings.json'), '{}')
  writeFileSync(join(STORE, '.claude-oauth-token'), 'fake-fleet-token\n')
})
afterAll(() => { rmSync(SANDBOX, { recursive: true, force: true }) })

describe('the main agent: provisioned folder trust', () => {
  const dotClaude = (): string => join(PROJECT, '.channels-config', '.claude.json')
  const existing = (data: Json): void => {
    mkdirSync(join(PROJECT, '.channels-config'), { recursive: true })
    writeFileSync(dotClaude(), JSON.stringify(data))
  }

  it('an existing .claude.json that lost its projects map gets the trust of the project root back', () => {
    existing({ hasCompletedOnboarding: true, userID: 'keep-me' })
    expect(ensureMainAgentIsolatedConfigDir('telegram')).not.toBeNull()
    const cfg = readJson(dotClaude())
    expect(trustFor(cfg, PROJECT)).toBe(true)
    expect(cfg.projects[PROJECT].hasCompletedProjectOnboarding).toBe(true)
    expect(cfg.userID).toBe('keep-me')
  })

  it('an existing config that trusts only another dir: the entry is added, the other one untouched', () => {
    existing({ hasCompletedOnboarding: true, projects: { '/somewhere/else': { hasTrustDialogAccepted: true, x: 1 } } })
    ensureMainAgentIsolatedConfigDir('telegram')
    const cfg = readJson(dotClaude())
    expect(trustFor(cfg, PROJECT)).toBe(true)
    expect(cfg.projects['/somewhere/else']).toEqual({ hasTrustDialogAccepted: true, x: 1 })
  })

  it('the first seed: stamped even when the shared config carries no trust for this dir', () => {
    writeFileSync(join(HOME, '.claude.json'), JSON.stringify({
      hasCompletedOnboarding: true, projects: { '/operators/own/project': { hasTrustDialogAccepted: true } },
    }))
    ensureMainAgentIsolatedConfigDir('telegram')
    expect(trustFor(readJson(dotClaude()), PROJECT)).toBe(true)
  })

  it('a second provision changes nothing in the file', () => {
    ensureMainAgentIsolatedConfigDir('telegram')
    const before = readFileSync(dotClaude(), 'utf-8')
    ensureMainAgentIsolatedConfigDir('telegram')
    expect(readFileSync(dotClaude(), 'utf-8')).toBe(before)
  })
})

describe('a sub-agent: the same provisioner, only its own dir', () => {
  it('stamps agents/<name>, and never the install root or the home', () => {
    const dir = join(SANDBOX, 'agents', 'worker')
    mkdirSync(dir, { recursive: true })
    ensureIsolatedChannelConfigDir('worker', 'telegram')
    const cfg = readJson(join(dir, '.claude-config', '.claude.json'))
    expect(trustFor(cfg, dir)).toBe(true)
    expect(trustFor(cfg, PROJECT)).toBeUndefined()
    expect(trustFor(cfg, HOME)).toBeUndefined()
  })
})

describe('applyProjectTrustConsent', () => {
  it('a complete consent is a no-op and keeps the counter', () => {
    const data: Json = { projects: { '/x': { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, projectOnboardingSeenCount: 3 } } }
    expect(applyProjectTrustConsent(data, '/x')).toBe(false)
    expect(data.projects['/x'].projectOnboardingSeenCount).toBe(3)
  })

  it('reports a change, and stamps the toplevel only when it is given', () => {
    const data: Json = {}
    expect(applyProjectTrustConsent(data, '/y')).toBe(true)
    expect(Object.keys(data.projects)).toEqual(['/y'])
    expect(applyProjectTrustConsent(data, '/y', '/root')).toBe(true)
    expect(trustFor(data, '/root')).toBe(true)
  })
})
