import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { connectorsHuTokenLaunchEnv } from '../web/connectors-hu-token-env.js'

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

  it('the launcher wires it through launchSecretRef, never a literal value', () => {
    const src = readFileSync(join(__dirname, '..', 'web', 'agent-process.ts'), 'utf-8')
    expect(src).toContain('${stateObserverEnv}${connectorsHuEnv}')
    expect(src).toMatch(/launchSecretRef\(`\$\{name\}\.CONNECTORS_HU_TOKEN`, value\)/)
  })
})
