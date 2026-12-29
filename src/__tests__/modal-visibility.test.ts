// The base .modal-overlay rule keeps an overlay at opacity 0 and visibility hidden until it gets .active. Three dialogs
// only dropped their [hidden] attribute (or were built without .active), so they never appeared: the channel approval,
// the API keys an MCP install asks for (the install then waited for ever), and the Slack smoke test's result.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const CSS = readFileSync(new URL('../../web/style.css', import.meta.url), 'utf-8')

function fn(name: string): string {
  const i = APP.indexOf(`\nfunction ${name}(`)
  return i < 0 ? '' : APP.slice(i + 1, APP.indexOf('\n}\n', i) + 2)
}

describe('every dialog becomes visible when it opens', () => {
  it('the premise: an overlay without .active is invisible', () => {
    expect(CSS).toMatch(/\.modal-overlay \{[^}]*visibility: hidden;/)
    expect(CSS).toMatch(/\.modal-overlay\.active \{[^}]*visibility: visible;/)
  })

  it.each(['openApproveModal', 'showEnvVarModal', 'showSmokeTestResult'])(
    '%s opens through openModal, which sets .active',
    (name) => {
      expect(fn(name)).toMatch(/\n\s*openModal\((overlay|modal)\)/)
      expect(fn('openModal')).toContain("overlay.classList.add('active')")
    },
  )

  it('no overlay is built in script without .active and without openModal', () => {
    const built = [...APP.matchAll(/overlay\.className = 'modal-overlay( [\w -]+)?'/g)].filter((m) => !/\bactive\b/.test(m[0]))
    for (const m of built) {
      const body = APP.slice(m.index, APP.indexOf('\n}\n', m.index))
      expect(body, m[0]).toContain('openModal(overlay)')
    }
  })
})

describe('the API keys dialog always answers the waiting install', () => {
  const start = APP.indexOf(';(function wireEnvVarModal()')
  const WIRE = APP.slice(start, APP.indexOf('\n})()', start) + 5)

  function setup() {
    const on: Record<string, () => void> = {}
    const el = (id: string) => ({ addEventListener: (_e: string, f: () => void) => { on[id] = f } })
    const modal: { hidden: boolean; _closeCheck?: () => Promise<boolean> } = { hidden: false }
    const answers: unknown[] = []
    const document = {
      getElementById: (id: string) => (id === 'envVarModal' ? modal : el(id)),
      querySelectorAll: () => [{ getAttribute: () => 'API_KEY', value: ' v ' }],
    }
    new Function('document', 'closeModal', 'answers', `let _envVarResolve = (v) => answers.push(v)\n${WIRE}`)(document, () => {}, answers)
    return { on, modal, answers }
  }

  it.each(['envVarModalClose', 'envVarSkipBtn'])('%s answers null', (id) => {
    const g = setup()
    g.on[id]()
    expect(g.answers).toEqual([null])
    expect(g.modal.hidden).toBe(true)
  })

  it('Escape (the close check) answers null too', async () => {
    const g = setup()
    await g.modal._closeCheck!()
    expect(g.answers).toEqual([null])
  })

  it('save answers with the typed keys', () => {
    const g = setup()
    g.on.envVarSaveBtn()
    expect(g.answers).toEqual([{ API_KEY: 'v' }])
  })
})
