// MAINLOGINAUTH1127 (review of #3185 on f5bef3ec): the decision (decideMainAuth) is pinned in main-auth.test.ts, but
// the WIRING was not: these mutants all survived the suite --
//   - gatherMainAuthInputs returning useLogin: false (the switch has no effect);
//   - gatherMainAuthInputs returning useLogin: true (the default flips: every subscription install on a shared root
//     would drop the fleet token for the main agent);
//   - the settings reader accepting nothing;
//   - the respawn guard's login branch (only a source-order test pinned it).
// This file runs the real settings store (config-overrides.json in a temp store), the real gatherMainAuthInputs and
// the real respawn guard; only the vault, the agent config lookups, the db and the shared-config state are faked.

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const h = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs')
  const os = require('node:os') as typeof import('node:os')
  const path = require('node:path') as typeof import('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mloginauth-'))
  fs.mkdirSync(path.join(root, 'store'), { recursive: true })
  // env.js reads its .env from here at import: keep the developer's real .env out of the test.
  process.env.CLAUDECLAW_ENV_DIR = root
  return { root, sent: [] as Array<[string, string, string]> }
})
const ROOT = h.root
const STORE = join(ROOT, 'store')
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

vi.mock('../config.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  MAIN_AGENT_ID: 'boss',
  PROJECT_ROOT: h.root,
  STORE_DIR: require('node:path').join(h.root, 'store'),
}))
vi.mock('../db.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createAgentMessage: (from: string, to: string, content: string) => { h.sent.push([from, to, content]); return 1 },
}))
vi.mock('../web/vault.js', () => ({ getSecret: () => null }))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  readAgentAuthMode: () => 'shared',
  readAgentCustomProvider: () => null,
}))
// The shared root, a fleet token on disk that this launch does not export: the 'fleet-token-unused' trigger.
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  ensureMainAgentIsolatedConfigDir: () => null,
  readMainSharedConfigState: (dir: string | null) => ({ isolatedConfigDir: dir, fleetToken: true, isolatedDirExists: false, fleetTokenExported: false }),
}))

const { setOverride, clearOverride } = await import('../settings-store.js')
const { gatherMainAuthInputs, decideMainAuth, applyMainAuth, mainAuthPaths } = await import('../web/main-auth.js')
const { resolveMainConfigDecision } = await import('../web/main-config-decision.js')

const TOKEN = 'sk-ant-oat01-test-token'
const inputs = () => gatherMainAuthInputs('shared', null, { projectRoot: ROOT, mainAgentId: 'boss' })
const log = () => { const p = join(STORE, 'channels-failures.log'); return existsSync(p) ? readFileSync(p, 'utf-8') : '' }

beforeEach(() => {
  for (const f of readdirSync(STORE)) rmSync(join(STORE, f), { recursive: true, force: true })
  writeFileSync(join(STORE, '.claude-oauth-token'), TOKEN + '\n')
  clearOverride('MAIN_AGENT_LOGIN_AUTH')
  h.sent.length = 0
})

describe('gatherMainAuthInputs reads MAIN_AGENT_LOGIN_AUTH through the settings store', () => {
  it('switch unset: useLogin false, and the main pane keeps the fleet token (today\'s rule)', () => {
    const i = inputs()
    expect(i.installMode).toBe('subscription')
    expect(i.useLogin).toBe(false)
    expect(decideMainAuth(i)).toMatchObject({ effective: 'subscription', token: TOKEN })
    expect(decideMainAuth(i).login).toBeUndefined()
  })
  it('MAIN_AGENT_LOGIN_AUTH=1: useLogin true, and the token is withheld from the main pane', () => {
    expect(setOverride('MAIN_AGENT_LOGIN_AUTH', '1').ok).toBe(true)
    const i = inputs()
    expect(i.useLogin).toBe(true)
    expect(decideMainAuth(i)).toMatchObject({ effective: 'subscription', token: '', login: true })
  })
  it('MAIN_AGENT_LOGIN_AUTH=0 set explicitly: useLogin false', () => {
    expect(setOverride('MAIN_AGENT_LOGIN_AUTH', '0').ok).toBe(true)
    expect(inputs().useLogin).toBe(false)
  })
})

describe('the respawn guard in login mode (behaviour, not source order)', () => {
  it('switch unset: the fleet-token-unused trigger still sends the isolation advice (control)', () => {
    const d = resolveMainConfigDecision()
    expect(d.trigger).toBe('fleet-token-unused')
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0][0]).toBe('respawn-guard')
    expect(log()).toContain('WARN fleet-token-unused')
  })
  it('MAIN_AGENT_LOGIN_AUTH=1: the same trigger sends no isolation advice, and the trace names the choice', () => {
    setOverride('MAIN_AGENT_LOGIN_AUTH', '1')
    const d = resolveMainConfigDecision()
    expect(d.trigger).toBe('fleet-token-unused')
    expect(h.sent).toHaveLength(0)
    expect(log()).toContain('runs on the /login session by choice (MAIN_AGENT_LOGIN_AUTH=1) -- no notice')
    expect(log()).not.toContain('WARN')
  })
})

describe('.main-auth-launched records the login mode', () => {
  it('login: true when the token is withheld, absent otherwise', () => {
    const paths = mainAuthPaths(STORE)
    setOverride('MAIN_AGENT_LOGIN_AUTH', '1')
    expect(applyMainAuth(decideMainAuth(inputs()), paths).ok).toBe(true)
    expect(JSON.parse(readFileSync(paths.launched, 'utf-8'))).toMatchObject({ effective: 'subscription', login: true })
    clearOverride('MAIN_AGENT_LOGIN_AUTH')
    expect(applyMainAuth(decideMainAuth(inputs()), paths).ok).toBe(true)
    expect(JSON.parse(readFileSync(paths.launched, 'utf-8')).login).toBeUndefined()
  })
})
