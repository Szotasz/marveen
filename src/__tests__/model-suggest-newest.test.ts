import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { claudeSupportForCli } from '../claude-cli-support.js'
import { CLAUDE_PICKER_MODELS, claudeFamilyVersion, newestClaudeModel } from '../web/claude-models.js'
import { classifyPersona, suggestForAgent } from '../web/model-suggest.js'

// MODELSUGGESTNEWEST1219: the Sonnet and Haiku suggestions were literals (claude-sonnet-5, claude-haiku-4-5), so after
// Sonnet 5.5 and Haiku 5.5 the analysis advised agents already on them to go back. They come from the picker list now.

const GENERAL = 'Általános asszisztens.'
const LIGHT = 'Sport, edzés, kerékpár, úszás, tréner.'

describe('the suggested Sonnet and Haiku are the newest ones the picker offers', () => {
  it('today that is Sonnet 5.6 and Haiku 5.5', () => {
    expect(suggestForAgent('a', 'claude-opus-5-5[1m]', GENERAL).suggestedModel).toBe('claude-sonnet-5-6')
    expect(suggestForAgent('a', 'claude-opus-5-5[1m]', LIGHT).suggestedModel).toBe('claude-haiku-5-5')
    expect(classifyPersona(GENERAL)).toMatchObject({ suggestedModel: 'claude-sonnet-5-6', reason: expect.stringContaining('Sonnet 5.6') })
    expect(classifyPersona(LIGHT)).toMatchObject({ suggestedModel: 'claude-haiku-5-5', reason: expect.stringContaining('Haiku 5.5') })
  })

  it('an agent on the newest model of its tier is left alone, one on the older is advised to move up', () => {
    expect(suggestForAgent('a', 'claude-sonnet-5-6', GENERAL).changeAdvised).toBe(false)
    expect(suggestForAgent('a', 'claude-haiku-5-5', LIGHT).changeAdvised).toBe(false)
    expect(suggestForAgent('a', 'claude-sonnet-5', GENERAL).changeAdvised).toBe(true)
  })

  it('no picker model of a family is newer than the one returned', () => {
    for (const family of ['opus', 'sonnet', 'haiku', 'fable'] as const) {
      const best = claudeFamilyVersion(newestClaudeModel(family))!
      expect(best.family).toBe(family)
      for (const m of CLAUDE_PICKER_MODELS) {
        const v = claudeFamilyVersion(m.id)!
        if (v.family === family) expect(v.version[0] * 100 + v.version[1], m.id).toBeLessThanOrEqual(best.version[0] * 100 + best.version[1])
      }
    }
  })

  it('a CLI too old for the newest one gets the newest it can start; an unmeasured CLI gets the newest', () => {
    const old = claudeSupportForCli('2.1.150')
    expect(suggestForAgent('a', 'claude-opus-5', GENERAL, 0, {}, old).suggestedModel).toBe('claude-sonnet-5')
    expect(suggestForAgent('a', 'claude-opus-5', LIGHT, 0, {}, old).suggestedModel).toBe('claude-haiku-4-5')
    expect(suggestForAgent('a', 'claude-opus-5', GENERAL, 0, {}, claudeSupportForCli(null)).suggestedModel).toBe('claude-sonnet-5-6')
  })

  it('a CLI too old for every model of the family still gets the newest one', () => {
    const none = { ...claudeSupportForCli('2.1.200'), unsupported: CLAUDE_PICKER_MODELS.map(m => ({ id: m.id.replace('[1m]', ''), minCli: '9.9.9' })) }
    expect(newestClaudeModel('sonnet', none)).toBe(newestClaudeModel('sonnet'))
    expect(newestClaudeModel('haiku', none)).toBe(newestClaudeModel('haiku'))
  })

  it('the route hands the installed CLI to the suggestion', () => {
    const route = readFileSync(new URL('../web/routes/agents.ts', import.meta.url), 'utf-8')
    const body = route.slice(route.indexOf("path === '/api/agents/model-suggest'"), route.indexOf("path === '/api/agents' && method === 'POST'"))
    expect(body).toContain('const cliSupport = claudeSupportForCli(cachedClaudeCliVersion())')
    expect(body).toContain('suggestForAgent(name, currentModel, personaText, contextTokens, signals, cliSupport)')
  })
})
