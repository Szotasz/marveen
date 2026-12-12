import { describe, expect, it, vi, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectorsHuTokenLaunchEnv } from '../web/connectors-hu-token-env.js'

const tmpRoot = mkdtempSync(join(tmpdir(), 'connectors-hu-token-'))
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: tmpRoot }))
const { readAgentConnectorsHuToken } = await import('../web/agent-config.js')
const agentConfig = (name: string, raw: string) => {
  mkdirSync(join(tmpRoot, 'agents', name), { recursive: true })
  writeFileSync(join(tmpRoot, 'agents', name, 'agent-config.json'), raw)
}

const FAKE = 'fake-token-value-123'
const ref = (v: string) => (v === FAKE ? `"$(cat '/tmp/launch-secrets/a.CONNECTORS_HU_TOKEN')"` : 'WRONG')

describe('connectorsHuTokenLaunchEnv', () => {
  it('flag off: no export, vault not even read', () => {
    const get = vi.fn(() => FAKE)
    expect(connectorsHuTokenLaunchEnv(false, false, get, ref, () => {})).toBe('')
    expect(get).not.toHaveBeenCalled()
  })

  it('flag on + secret: exports a file reference, the literal token is absent', () => {
    const out = connectorsHuTokenLaunchEnv(true, false, (id) => (id === 'CONNECTORS_HU_TOKEN' ? FAKE : null), ref, () => {})
    expect(out).toBe(`export CONNECTORS_HU_TOKEN="$(cat '/tmp/launch-secrets/a.CONNECTORS_HU_TOKEN')" && `)
    expect(out).not.toContain(FAKE)
  })

  it.each([null, undefined, '', '   '])('flag on + missing secret (%j): no export, warns, no crash', (v) => {
    const warn = vi.fn()
    expect(connectorsHuTokenLaunchEnv(true, false, () => v, ref, warn)).toBe('')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('CONNECTORS_HU_TOKEN')
  })

  it('main agent is not affected even with the flag on', () => {
    expect(connectorsHuTokenLaunchEnv(true, true, () => FAKE, ref, () => {})).toBe('')
  })

  it('a run-as agent is refused: no export, one warning, the vault and the file writer are never touched', () => {
    const get = vi.fn(() => FAKE)
    const makeRef = vi.fn(ref)
    const warn = vi.fn()
    expect(connectorsHuTokenLaunchEnv(true, false, get, makeRef, warn, true)).toBe('')
    expect(get).not.toHaveBeenCalled()
    expect(makeRef).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('run-as')
    expect(warn.mock.calls[0][0]).not.toContain(FAKE)
  })

  it('a run-as flag of false (the default) leaves the normal export in place', () => {
    expect(connectorsHuTokenLaunchEnv(true, false, () => FAKE, ref, () => {}, false)).toContain('export CONNECTORS_HU_TOKEN=')
    expect(connectorsHuTokenLaunchEnv(true, false, () => FAKE, ref, () => {})).toContain('export CONNECTORS_HU_TOKEN=')
  })

  it('flag off with run-as: silent (no warning for an agent that never asked)', () => {
    const warn = vi.fn()
    expect(connectorsHuTokenLaunchEnv(false, false, () => FAKE, ref, warn, true)).toBe('')
    expect(warn).not.toHaveBeenCalled()
  })

  it('the launcher wires it through launchSecretRef, never a literal value', () => {
    const src = readFileSync(join(__dirname, '..', 'web', 'agent-process.ts'), 'utf-8')
    expect(src).toContain('${stateObserverEnv}${connectorsHuEnv}')
    expect(src).toMatch(/launchSecretRef\(`\$\{name\}\.CONNECTORS_HU_TOKEN`, value\)/)
  })
})

describe('readAgentConnectorsHuToken: default off', () => {
  it('only a literal true is on; missing, false, a string, a number or a broken file is off', () => {
    agentConfig('on', '{"connectorsHuToken":true}')
    agentConfig('off', '{"connectorsHuToken":false}')
    agentConfig('missing', '{"model":"claude-opus-5"}')
    agentConfig('string', '{"connectorsHuToken":"true"}')
    agentConfig('number', '{"connectorsHuToken":1}')
    agentConfig('broken', '{not json')
    expect(readAgentConnectorsHuToken('on')).toBe(true)
    expect(readAgentConnectorsHuToken('off')).toBe(false)
    expect(readAgentConnectorsHuToken('missing')).toBe(false)
    expect(readAgentConnectorsHuToken('string')).toBe(false)
    expect(readAgentConnectorsHuToken('number')).toBe(false)
    expect(readAgentConnectorsHuToken('broken')).toBe(false)
    expect(readAgentConnectorsHuToken('no-such-agent')).toBe(false)
  })
})

describe('the launcher binding', () => {
  const SRC = readFileSync(join(__dirname, '..', 'web', 'agent-process.ts'), 'utf-8')
  const at = SRC.indexOf('const connectorsHuEnv = connectorsHuTokenLaunchEnv(')
  const call = SRC.slice(at, SRC.indexOf('\n    )\n', at))

  it('feeds the per-agent flag, the main-agent exclusion and the vault reader into the decision', () => {
    expect(at).toBeGreaterThan(0)
    expect(call).toMatch(/readAgentConnectorsHuToken\(name\),/)
    expect(call).toMatch(/name === MAIN_AGENT_ID,/)
    expect(call).toMatch(/\bgetSecret,/)
  })

  it('passes the run-as state of the agent as the last argument, and a remote agent never reaches this path', () => {
    expect(call).toMatch(/!!agentTmuxTarget\(name\)\.runAsUser,[^\n]*\n?$/)
    expect(SRC.slice(0, at)).toMatch(/startRemoteAgentProcess/)
  })

  it('the piece sits between the observer export and cd, before the final command', () => {
    expect(SRC).toMatch(/\$\{stateObserverEnv\}\$\{connectorsHuEnv\}\$\{codeModeEnv\}cd "\$\{launchCwd\}"/)
  })

  it('documents who can read the token (the owner-readable secret file), and that remote and run-as agents are not covered', () => {
    const MOD = readFileSync(join(__dirname, '..', 'web', 'connectors-hu-token-env.ts'), 'utf-8')
    expect(MOD).toMatch(/run-as/)
    expect(MOD).toMatch(/remote/)
  })
})
