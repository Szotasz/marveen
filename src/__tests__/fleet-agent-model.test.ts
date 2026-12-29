import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readFleetAgentModel, type FleetAgentModelDeps } from '../web/fleet-agent-model.js'

// Measured on a live install 2026-11-18: the model suggestion showed DEFAULT_AGENT_MODEL as the MAIN agent's current
// model (readAgentModel reads its agent-config.json, which does not exist) while it was launched with the --model of
// .env MAIN_AGENT_MODEL.

const SRC = join(__dirname, '..')
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf-8')
// strip line comments so a pin cannot be satisfied (or broken) by prose
const code = (rel: string) => read(rel).split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n')

describe('readFleetAgentModel', () => {
  const calls: string[] = []
  const deps = (provider: string | null): FleetAgentModelDeps => {
    calls.length = 0
    return {
      mainAgentId: 'main-bot',
      mainCustomProvider: () => provider,
      main: () => { calls.push('main'); return 'claude-opus-5-5[1m]' },
      fromConfig: (n) => { calls.push('config:' + n); return 'model-of-' + n },
    }
  }

  it('the main agent: the launch source (readConfiguredMainModel), [1m] kept as --model gets it', () => {
    expect(readFleetAgentModel('main-bot', deps(null))).toBe('claude-opus-5-5[1m]')
    expect(calls).toEqual(['main'])
  })

  it('the main agent on a custom provider: its agent-config.json model, which the launch exports as ANTHROPIC_MODEL', () => {
    expect(readFleetAgentModel('main-bot', deps('hostinger-router'))).toBe('model-of-main-bot')
    expect(calls).toEqual(['config:main-bot'])
  })

  it('a sub-agent: readAgentModel, unchanged, whatever the main agent runs on', () => {
    expect(readFleetAgentModel('finance-agent', deps(null))).toBe('model-of-finance-agent')
    expect(readFleetAgentModel('finance-agent', deps('hostinger-router'))).toBe('model-of-finance-agent')
  })

  it('a name that only resembles the main id is a sub-agent (exact match)', () => {
    readFleetAgentModel('main-bot-handoff', deps(null))
    expect(calls).toEqual(['config:main-bot-handoff'])
  })

  it('the live deps read each source from its own reader', () => {
    const src = code('web/fleet-agent-model.ts')
    expect(src).toMatch(/main:\s*\(\)\s*=>\s*readConfiguredMainModel\(\)/)
    expect(src).toMatch(/fromConfig:\s*\(name\)\s*=>\s*readAgentModel\(name\)/)
    expect(src).toMatch(/mainCustomProvider:\s*\(\)\s*=>\s*readAgentCustomProvider\(MAIN_AGENT_ID\)/)
    expect(src).toMatch(/mainAgentId:\s*MAIN_AGENT_ID/)
  })

  it('the custom-provider launch does take the model from the main agent config (the premise of the branch above)', () => {
    const helper = readFileSync(join(SRC, '..', 'scripts', 'main-agent-custom-provider.mjs'), 'utf-8')
    expect(helper).toMatch(/readAgentModel\(MAIN_AGENT_ID\)/)
    expect(helper).toMatch(/export ANTHROPIC_MODEL=\$\{sq\(model\)\}/)
  })
})

describe('wiring: the dashboard reads of the MAIN agent model go through readFleetAgentModel', () => {
  it('model-suggest: the current model of every row (the main agent is the first row)', () => {
    const src = code('web/routes/agents.ts')
    expect(src).toMatch(/const results = \[MAIN_AGENT_ID, \.\.\.names\]\.map\(name => \{[\s\S]*?const currentModel = [^\n]*readFleetAgentModel\(name\)/)
    expect(src).not.toMatch(/const currentModel = [^\n]*readAgentModel\(/)
  })

  it('model-suggest: a stored "latest" choice of the main agent does not stand in for the model it runs on', () => {
    // The two real lines, run with stubs: a pin on their text alone let the "latest" branch win for the main agent.
    const src = code('web/routes/agents.ts')
    const lines = src.match(/const latest = ([^\n]+)\n\s*const currentModel = ([^\n]+)/)
    expect(lines).not.toBeNull()
    const modelOf = (name: string): string => new Function(
      'name', 'MAIN_AGENT_ID', 'agentLatestModel', 'newestForChoice', 'cachedClaudeCliVersion', 'readFleetAgentModel',
      `const latest = ${lines![1]}; return ${lines![2]}`,
    )(name, 'main-bot', () => ({ choice: 'opus' }), () => 'newest-opus', () => null, (n: string) => 'launch-model-of-' + n)
    expect(modelOf('main-bot')).toBe('launch-model-of-main-bot')
    expect(modelOf('finance-agent')).toBe('newest-opus')
  })

  it('federation: both directory entries of the main agent', () => {
    const src = code('web/routes/federation.ts')
    expect(src.match(/readFleetAgentModel\(MAIN_AGENT_ID\)/g)?.length).toBe(2)
    expect(src).not.toMatch(/readAgentModel\(\s*MAIN_AGENT_ID\s*\)/)
  })
})
