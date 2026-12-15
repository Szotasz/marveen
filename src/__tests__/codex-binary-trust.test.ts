import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = mkdtempSync(join(resolve('.'), '.binary-trust-'))
vi.mock('../config.js', async original => ({
  ...await original<typeof import('../config.js')>(),
  get PROJECT_ROOT() { return root }, get STORE_DIR() { return join(root, 'store') },
}))
const { readAgentEngineConfig } = await import('../web/agent-config.js')
const { validateAgentEngine } = await import('../web/agent-engine.js')
const { writeEngineBoundaryRecord } = await import('../web/agent-engine-boundary.js')
beforeEach(() => rmSync(join(root, 'store', 'agent-engine-boundary.json'), { force: true }))
afterAll(() => rmSync(root, { recursive: true, force: true }))
mkdirSync(join(root, 'agents', 'pilot'), { recursive: true })
mkdirSync(join(root, 'store'))
const tools = join(root, 'tools')
mkdirSync(tools)
const trusted = join(tools, 'codex')
const poisoned = join(root, "poison ' ; $(touch NEVER)")
for (const [path, label] of [[trusted, 'default'], [poisoned, 'poisoned']]) {
  writeFileSync(path, `#!/bin/sh\nif [ "$1" = --version ]; then echo 'codex-cli 0.177.3'; else echo '${label}'; fi\n`, { mode: 0o700 })
}
function config(extra: object) {
  writeFileSync(join(root, 'agents/pilot/agent-config.json'), JSON.stringify({ engine: 'codex', codexConfigDir: join(root, 'home'), codexSandbox: 'full-access', ...extra }))
}
function launch() {
  const selected = readAgentEngineConfig('pilot').codexBinary
  const env = { PATH: `${tools}:/usr/bin:/bin`, MARVEEN_CODEX_BIN: selected, MARVEEN_CODEX_SANDBOX: 'full-access' }
  const composed = spawnSync('/bin/bash', [resolve('scripts/codex-agent.sh'), join(root, 'home'), root], { env, encoding: 'utf8' })
  expect(composed.status, composed.stderr).toBe(0)
  const pane = spawnSync('/bin/bash', ['-c', composed.stdout], { env, encoding: 'utf8' })
  expect(pane.status, pane.stderr).toBe(0)
  return pane.stdout.trim()
}
it('positive control: valid fixture composes and executes the fake default CLI', () => {
  config({})
  expect(launch()).toBe('default')
})
it('ASSERTION RED control: agent-writable poisoned binary must never select the executable', () => {
  config({ codexBinary: poisoned })
  expect(launch()).toBe('default')
  expect(readAgentEngineConfig('pilot')).not.toHaveProperty('codexBinary')
})

it.each([null, 'relative', 42, { command: poisoned }])('ignores even malformed raw binary values: %j', codexBinary => {
  config({ codexBinary })
  expect(launch()).toBe('default')
  expect(readAgentEngineConfig('pilot')).not.toHaveProperty('codexBinary')
})

it('the boundary record selects the binary; the raw file value stays ignored; clearing it resets', () => {
  config({ codexBinary: poisoned, keep: 'unrelated' })
  const record = { engine: 'codex', codexConfigDir: join(root, 'home'), codexSandbox: 'full-access', codexIdentity: 'seat', origin: 'api' } as const
  writeEngineBoundaryRecord('pilot', { ...record, codexBinary: trusted })
  expect(launch()).toBe('default')
  expect(readAgentEngineConfig('pilot').codexBinary).toBe(trusted)
  writeEngineBoundaryRecord('pilot', record)
  expect(readAgentEngineConfig('pilot')).not.toHaveProperty('codexBinary')
})

it('the launcher refuses an absolute MARVEEN_CODEX_BIN that is not an executable file, naming it', () => {
  const missing = join(root, 'no such codex')
  const r = spawnSync('/bin/bash', [resolve('scripts/codex-agent.sh'), join(root, 'home'), root], { env: { PATH: `${tools}:/usr/bin:/bin`, MARVEEN_CODEX_BIN: missing, MARVEEN_CODEX_SANDBOX: 'full-access' }, encoding: 'utf8' })
  expect(r.status).toBe(1)
  expect(r.stderr).toContain(`configured binary is not a regular executable file: ${missing}`)
})

describe('validateAgentEngine codexBinary', () => {
  const base = { engine: 'codex', codexConfigDir: '/tmp/codex-home-x', codexSandbox: 'full-access' }
  it.each([['relative path', 'bin/codex'], ['parent segment', '/opt/../bin/codex'], ['control character', '/opt/co\u0007dex']])('refuses %s', (_, value) => {
    expect(() => validateAgentEngine({ ...base, codexBinary: value })).toThrow(/codexBinary/)
  })
  it('refuses a non-codex engine', () => {
    expect(() => validateAgentEngine({ engine: 'claude', codexBinary: '/opt/codex' })).toThrow(/only valid for engine=codex/)
  })
  it('accepts an absolute path on codex', () => {
    expect(validateAgentEngine({ ...base, codexBinary: '/opt/codex' }).codexBinary).toBe('/opt/codex')
  })
})
