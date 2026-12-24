import { describe, expect, it } from 'vitest'
import { omitDefaultCodexIdentity, validateAgentEngine } from '../web/agent-engine.js'

const codex = { engine: 'codex', codexConfigDir: '/var/lib/marveen/codex-canary' }
describe('Codex launch option validation', () => {
  it('retains accepted launch-only options, including shell metacharacters as literal path characters', () => {
    const codexBinary = "/opt/codex canary/cli ' ; $(touch marker) `touch marker`"
    expect(validateAgentEngine({ ...codex, codexBinary })).toEqual({
      ...codex, codexIdentity: 'seat', codexSandbox: 'relay', codexBinary,
    })
  })
  it.each([undefined, null])('omits a reset binary %s and never persists a launch override in agent config', codexBinary => {
    const config = validateAgentEngine({ ...codex, codexBinary })
    expect(config).not.toHaveProperty('codexBinary')
    expect(omitDefaultCodexIdentity({ ...config, codexBinary: '/opt/cli' })).not.toHaveProperty('codexBinary')
  })
  it.each([true, 42, [], {}, '', 'codex', './codex', '../codex', '/opt/../bin/codex', '/opt/..', '/opt/cli\n', '/opt/cli\r', '/opt/cli\t', '/opt/cli\0', '/opt/cli\x7f', '/opt/cli\x85'])('refuses malformed binary %j', codexBinary => {
    expect(() => validateAgentEngine({ ...codex, codexBinary })).toThrow(/codexBinary/)
  })
  it.each([{ codexBinary: '/opt/codex' }])('refuses nondefault Codex option on Claude: %j', options => {
    expect(() => validateAgentEngine({ engine: 'claude', ...options })).toThrow(/only valid for engine=codex/)
  })
})
