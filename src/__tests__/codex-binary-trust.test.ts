import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = mkdtempSync(join(resolve('.'), '.binary-trust-'))
vi.mock('../config.js', async original => ({
  ...await original<typeof import('../config.js')>(),
  get PROJECT_ROOT() { return root }, get STORE_DIR() { return join(root, 'store') },
}))
const { readAgentEngineConfig } = await import('../web/agent-config.js')
const { writeAgentCodexLaunchOverride, codexLaunchOverridesPath } = await import('../web/agent-codex-launch-store.js')
beforeEach(() => rmSync(codexLaunchOverridesPath(), { force: true, recursive: true }))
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

it('protected selection wins over poison; resetting never imports the raw value', () => {
  config({ codexBinary: poisoned, keep: 'unrelated' })
  writeAgentCodexLaunchOverride('pilot', trusted)
  expect(launch()).toBe('default')
  expect(readAgentEngineConfig('pilot').codexBinary).toBe(trusted)
  writeAgentCodexLaunchOverride('pilot', null)
  expect(launch()).toBe('default')
  expect(readAgentEngineConfig('pilot')).not.toHaveProperty('codexBinary')
})

it.each(['{', '[]', '{"pilot":{"codexBinary":"relative"}}'])('malformed protected data refuses launch, never trusting poison: %s', data => {
  config({ codexBinary: poisoned })
  writeFileSync(codexLaunchOverridesPath(), data)
  expect(() => launch()).toThrow(/Invalid Codex launch overrides/)
})
