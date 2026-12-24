import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { humanModelLabel } from '../web/claude-models.js'

// MODELLATEST1223, the dashboard side: the two choices in both model pickers, the "(always the newest)" suffix on the
// card and in the details, and a picker that keeps showing the choice instead of the concrete model behind it.

const read = (p: string) => readFileSync(new URL(`../../web/${p}`, import.meta.url), 'utf-8')
const APP = read('app.js')
const INDEX = read('index.html')
const HU = read('lang/hu.js')
const EN = read('lang/en.js')
const fnSource = (name: string) => { const i = APP.indexOf(`function ${name}(`); return i < 0 ? '' : APP.slice(i, APP.indexOf('\n}\n', i) + 2) }
const t = (k: string) => k
const api = () => new Function('t', `${fnSource('withLatestModelSuffix')}\n${fnSource('agentPickerModel')}\nreturn { withLatestModelSuffix, agentPickerModel }`)(t) as {
  withLatestModelSuffix: (text: string, a: unknown) => string
  agentPickerModel: (a: unknown) => string
}
const LATEST = { choice: 'latest:sonnet', label: 'Sonnet 5.6', fallback: false }

describe('the model pickers', () => {
  it.each(['agentModel', 'editAgentModel'])('%s offers the newest Opus and Sonnet as a choice', (id) => {
    const start = INDEX.indexOf(`<select id="${id}">`)
    const html = INDEX.slice(start, INDEX.indexOf('</select>', start))
    expect(html).toContain('<option value="latest:opus" data-i18n="agents.model.latest_opus">')
    expect(html).toContain('<option value="latest:sonnet" data-i18n="agents.model.latest_sonnet">')
  })

  it('the picker shows the choice; any other agent shows its model as before', () => {
    expect(api().agentPickerModel({ latestModel: LATEST, activeModel: 'claude-sonnet-5-6', model: 'claude-sonnet-5-6' })).toBe('latest:sonnet')
    expect(api().agentPickerModel({ latestModel: null, activeModel: 'claude-opus-5', model: 'x' })).toBe('claude-opus-5')
    expect(api().agentPickerModel({ model: 'claude-opus-5' })).toBe('claude-opus-5')
    expect(api().agentPickerModel({})).toBe('claude-opus-4-8[1m]')
    expect(APP).toContain('const mv = agentPickerModel(currentAgent)')
  })
})

describe('the shown model', () => {
  it('says that it follows the newest, or that it is a temporary fallback', () => {
    expect(api().withLatestModelSuffix('Sonnet 5.6', { latestModel: LATEST })).toBe('Sonnet 5.6 (agents.model.latest_suffix)')
    expect(api().withLatestModelSuffix('Haiku 4.5', { latestModel: { ...LATEST, fallback: true } })).toBe('Haiku 4.5 (agents.model.latest_fallback_suffix)')
    expect(api().withLatestModelSuffix('claude-opus-5', { latestModel: null })).toBe('claude-opus-5')
    expect(api().withLatestModelSuffix('claude-opus-5', {})).toBe('claude-opus-5')
  })

  it('is used on the card and in the details, also after a restart', () => {
    expect(APP.includes('withLatestModelSuffix(agent.latestModel ? agent.latestModel.label : (agent.model || \'inherit\'), agent)')).toBe(true)
    expect(APP.includes("textContent = withLatestModelSuffix(currentAgent.activeModel || currentAgent.model || 'inherit', currentAgent)")).toBe(true)
    expect(APP.includes('display.textContent = withLatestModelSuffix(displayModel, currentAgent)')).toBe(true)
    expect(APP.includes('currentAgent.latestModel = data.latestModel')).toBe(true)
  })

  it('the server\'s label is the readable model name', () => {
    expect(humanModelLabel('claude-sonnet-5-6')).toBe('Sonnet 5.6')
    const ROUTE = readFileSync(new URL('../web/routes/agents.ts', import.meta.url), 'utf-8')
    expect(ROUTE).toContain('label: humanModelLabel(latest.model)')
  })
})

describe('the texts', () => {
  it.each(['latest_opus', 'latest_sonnet', 'latest_suffix', 'latest_fallback_suffix'])('agents.model.%s is in both languages', (k) => {
    expect(HU).toContain(`'agents.model.${k}':`)
    expect(EN).toContain(`'agents.model.${k}':`)
  })
})
