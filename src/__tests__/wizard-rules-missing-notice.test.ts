// When the generation failed and even the shared rules could not be added to the template, the create answer says
// `rulesMissing: true` (agent-create-characterization-second-half pins that). The wizard's notice on step 3 says it too:
// it is the one case where a new agent runs without the fleet rules, and a log line nobody reads was all that told it.
// The shipped notice code runs here against fakes.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const web = (f: string) => readFileSync(new URL(`../../web/${f}`, import.meta.url), 'utf-8')

// A top-level function declaration, up to its closing brace at column 0.
function fn(name: string): string {
  const i = APP.indexOf(`\nfunction ${name}(`)
  if (i < 0) throw new Error(`not found: ${name}`)
  return APP.slice(i + 1, APP.indexOf('\n}\n', i) + 2)
}

function paint(state: unknown) {
  const els: Record<string, { textContent: string; hidden: boolean }> = {}
  for (const id of ['wizardPendingBanner', 'wizardPendingTitle', 'wizardPendingBody', 'wizardPendingDetail']) els[id] = { textContent: '', hidden: true }
  const render = new Function('document', 't', 'state', `let wizardPersonalityPending = state\n${fn('renderWizardPendingBanner')}\nreturn renderWizardPendingBanner`)(
    { getElementById: (id: string) => els[id] ?? null }, (k: string) => k, state,
  ) as () => void
  render()
  return els
}

describe('the wizard notice of a template personality', () => {
  it('says the shared rules are missing when the answer says so', () => {
    const els = paint({ detail: 'llm timeout', warning: '', rulesMissing: true })
    expect(els.wizardPendingBanner.hidden).toBe(false)
    expect(els.wizardPendingBody.textContent).toContain('agents.wizard.pending_body')
    expect(els.wizardPendingBody.textContent).toContain('agents.wizard.pending_rules_missing')
  })

  it('says nothing of the kind when the rules are in', () => {
    const els = paint({ detail: 'llm timeout', warning: '', rulesMissing: false })
    expect(els.wizardPendingBody.textContent).toBe('agents.wizard.pending_body')
  })

  it('takes the flag from the create answer', () => {
    const i = APP.indexOf('wizardPersonalityPending = result.personalityPending')
    expect(i).toBeGreaterThan(0)
    expect(APP.slice(i, APP.indexOf(': null', i))).toContain('rulesMissing: result.rulesMissing === true')
  })

  it.each(['hu', 'en'])('has its text in %s', (lang) => {
    expect(web(`lang/${lang}.js`)).toMatch(/'agents\.wizard\.pending_rules_missing':\s+'[^']{40,}'/)
  })
})
