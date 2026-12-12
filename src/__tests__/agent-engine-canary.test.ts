import { describe, expect, it } from 'vitest'
import { omitDefaultCodexIdentity, validateAgentEngine } from '../web/agent-engine.js'

const codex = { engine: 'codex', codexConfigDir: '/var/lib/marveen/codex-canary' }
describe('Codex launch option validation', () => {
  it('retains accepted launch-only options, including shell metacharacters as literal path characters', () => {
    const codexBinary = "/opt/codex canary/cli ' ; $(touch marker) `touch marker`"
    expect(validateAgentEngine({ ...codex, codexBinary, codexHideStatusLine: true })).toEqual({
      ...codex, codexIdentity: 'seat', codexSandbox: 'relay', codexBinary, codexHideStatusLine: true,
    })
  })
  it.each([undefined, null, false])('omits default footer choice %s from resolved and persisted configs', codexHideStatusLine => {
    for (const engine of ['claude', 'codex']) {
      const config = validateAgentEngine({ ...codex, engine, codexBinary: null, codexHideStatusLine })
      expect(config).not.toHaveProperty('codexBinary')
      expect(config).not.toHaveProperty('codexHideStatusLine')
      const persisted = omitDefaultCodexIdentity({ ...config, codexBinary: null, codexHideStatusLine })
      expect(persisted).not.toHaveProperty('codexBinary')
      expect(persisted).not.toHaveProperty('codexHideStatusLine')
    }
  })
  it.each(['true', 'false', '', 0, 1, [], {}])('refuses nonboolean footer choice %j', codexHideStatusLine => {
    expect(() => validateAgentEngine({ ...codex, codexHideStatusLine })).toThrow(/codexHideStatusLine must be a boolean/)
  })
  it.each([true, 42, [], {}, '', 'codex', './codex', '../codex', '/opt/../bin/codex', '/opt/..', '/opt/cli\n', '/opt/cli\r', '/opt/cli\t', '/opt/cli\0', '/opt/cli\x7f', '/opt/cli\x85'])('refuses malformed binary %j', codexBinary => {
    expect(() => validateAgentEngine({ ...codex, codexBinary })).toThrow(/codexBinary/)
  })
  it.each([{ codexBinary: '/opt/codex' }, { codexHideStatusLine: true }])('refuses nondefault Codex option on Claude: %j', options => {
    expect(() => validateAgentEngine({ engine: 'claude', ...options })).toThrow(/only valid for engine=codex/)
  })
})
