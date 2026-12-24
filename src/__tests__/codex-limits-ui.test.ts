// CODEXUI1213 (Samu 96654): the agent editor states a Codex agent's limits from its OWN sandbox. The sandboxed-mode
// text is only true under relay; a full-access Codex agent gets the full-access text, so the editor never claims a
// boundary the agent does not have. codexLimitsKey is evaluated OUT OF the shipped web/app.js.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const APP = readFileSync(join(__dirname, '../../web/app.js'), 'utf-8')
const HU = readFileSync(join(__dirname, '../../web/lang/hu.js'), 'utf-8')
const EN = readFileSync(join(__dirname, '../../web/lang/en.js'), 'utf-8')

function limitsKey(): (a: Record<string, unknown>) => string | null {
  const fn = APP.match(/function codexLimitsKey\(agent\) \{[\s\S]*?\n\}/)
  if (!fn) throw new Error('codexLimitsKey not found in web/app.js')
  return new Function(`${fn[0]}; return codexLimitsKey`)()
}

describe('the Codex limits text in the agent editor follows the agent sandbox', () => {
  const key = limitsKey()

  it('relay: the sandboxed-mode text', () => {
    expect(key({ engine: 'codex', codexSandbox: 'relay' })).toBe('agents.engine.codex_limits_relay')
  })

  // CODEXWEBSEARCH1224
  it('relay with web search on: the text that says so; full access never takes it', () => {
    expect(key({ engine: 'codex', codexSandbox: 'relay', codexWebSearch: true })).toBe('agents.engine.codex_limits_relay_search')
    expect(key({ engine: 'codex', codexSandbox: 'full-access', codexWebSearch: true })).toBe('agents.engineBoundary.dialog_full_access')
  })

  it('full access: the full-access text of the confirmation, never the sandboxed-mode one', () => {
    expect(key({ engine: 'codex', codexSandbox: 'full-access' })).toBe('agents.engineBoundary.dialog_full_access')
  })

  it('an unknown sandbox or a Claude agent: no text', () => {
    expect(key({ engine: 'codex' })).toBeNull()
    expect(key({ engine: 'codex', codexSandbox: 'other' })).toBeNull()
    expect(key({ engine: 'claude', codexSandbox: 'full-access' })).toBeNull()
  })

  it('both keys exist in both languages', () => {
    for (const lang of [HU, EN]) {
      expect(lang).toContain("'agents.engine.codex_limits_relay':")
      expect(lang).toContain("'agents.engineBoundary.dialog_full_access':")
    }
  })

  it('the editor takes the box text from codexLimitsKey and hides the box without one', () => {
    const open = APP.match(/async function openAgentDetail\(agentName\) \{[\s\S]*?\n\}/)![0]
    expect(open).toContain('  const limitsKey = codexLimitsKey(currentAgent)\n')
    expect(open).toContain('  limitsBox.hidden = !limitsKey\n')
    expect(open).toContain("  if (limitsKey) { limitsBox.setAttribute('data-i18n', limitsKey); limitsBox.textContent = t(limitsKey) }\n")
  })
})
