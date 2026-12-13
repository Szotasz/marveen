// CODEXCONFHATAR1212 (Dani B3): the engine boundary banner's one-click confirmation. The body it sends and the text the
// owner reads come from one object, evaluated OUT OF the shipped web/app.js (as agent-card-own-channel.test.ts does).
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const APP = readFileSync(join(__dirname, '../../web/app.js'), 'utf-8')
const HU = readFileSync(join(__dirname, '../../web/lang/hu.js'), 'utf-8')
const EN = readFileSync(join(__dirname, '../../web/lang/en.js'), 'utf-8')

type Agent = Record<string, unknown>
function helpers(): { body: (a: Agent) => Record<string, unknown> | null; fullAccess: (a: Agent) => boolean } {
  const body = APP.match(/function engineBoundaryConfirmBody\(agent\) \{[\s\S]*?\n\}/)
  const full = APP.match(/function engineBoundaryFullAccess\(agent\) \{[\s\S]*?\n\}/)
  if (!body || !full) throw new Error('engine boundary helpers not found in web/app.js')
  return new Function(`${body[0]}\n${full[0]}; return { body: engineBoundaryConfirmBody, fullAccess: engineBoundaryFullAccess }`)()
}
const text = (src: string, key: string) => {
  const m = src.match(new RegExp(`'agents\\.engineBoundary\\.${key}':\\s*'((?:[^'\\\\]|\\\\.)*)'`))
  if (!m) throw new Error(`${key} not found`)
  return m[1]
}

describe('the engine boundary confirmation sends what it says', () => {
  const { body, fullAccess } = helpers()

  it('a waiting engine sets claude only, whatever Codex values the agent carries', () => {
    expect(body({ engine: 'claude', pending: ['engine'] })).toEqual({ engine: 'claude' })
    expect(body({ engine: 'codex', codexConfigDir: '/x', codexIdentity: 'overrides', codexSandbox: 'full-access', pending: ['engine', 'codexSandbox'] }))
      .toEqual({ engine: 'claude' })
    expect(fullAccess({ engine: 'codex', codexSandbox: 'full-access', pending: ['engine', 'codexSandbox'] })).toBe(false)
  })

  it('a waiting sandbox sets the sandbox only, and that is the full-access variant', () => {
    const agent = { engine: 'codex', codexConfigDir: '/x', codexIdentity: 'seat', codexSandbox: 'full-access', pending: ['codexSandbox'] }
    expect(body(agent)).toEqual({ codexSandbox: 'full-access' })
    expect(fullAccess(agent)).toBe(true)
  })

  it('nothing waiting, nothing to send', () => {
    expect(body({ engine: 'codex', codexSandbox: 'relay' })).toBeNull()
    expect(fullAccess({ engine: 'codex', codexSandbox: 'full-access' })).toBe(false)
  })

  it('the dialog names the set it sends: claude for the engine variant, full access for the other', () => {
    expect(text(HU, 'dialog_engine')).toContain('Claude')
    expect(text(EN, 'dialog_engine')).toContain('Claude')
    // CODEXUI1213: the final full-access text (Marveen 96602) opens with the set's name.
    expect(text(HU, 'dialog_full_access')).toMatch(/^Teljes hozzáférés:/)
    expect(text(EN, 'dialog_full_access')).toMatch(/^Full access:/)
    const fn = APP.match(/async function confirmEngineBoundary\(agent\) \{[\s\S]*?\n\}/)![0]
    expect(fn).toContain('  const body = engineBoundaryConfirmBody(agent)\n')
    expect(fn).toContain('  const fullAccess = engineBoundaryFullAccess(agent)\n')
    expect(fn).toContain("t(fullAccess ? 'agents.engineBoundary.dialog_full_access' : 'agents.engineBoundary.dialog_engine'")
    expect(fn).toContain('body: JSON.stringify(body)')
    expect(fn).not.toMatch(/body\.[a-zA-Z]+\s*=/)
  })
})
