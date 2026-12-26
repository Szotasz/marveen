import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

// MODELCARDOWNER1219: the cards made from the model analysis went to the literal 'marveen'. On an install whose main
// agent has another id nobody is behind that name, so moving the card to in progress woke no one. They go to the
// install's own main agent. Runs the shipped click handler of the "create cards" button.

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const START = "createBtn.addEventListener('click', "
const i = APP.indexOf(START, APP.indexOf("document.getElementById('createModelChangeCardsBtn')"))
const HANDLER = APP.slice(i + START.length, APP.indexOf('\n      })\n', i) + '\n      }'.length)
const MAIN_AGENT_ID_SRC = APP.slice(APP.indexOf('function mainAgentId() {'), APP.indexOf('\n}\n', APP.indexOf('function mainAgentId() {')) + 2)

const CHANGES = [
  { agent: 'anna', currentModel: 'claude-opus-4-8', suggestedModel: 'claude-sonnet-5-5', reason: 'light work' },
  { agent: 'bela', currentModel: 'claude-opus-4-8', suggestedModel: 'claude-haiku-5-5', reason: 'short replies' },
]

async function clickCreate(opts: { loaded?: string; server?: string; confirmed?: boolean; answer?: (body: Record<string, unknown>) => { status: number; reason?: string } }) {
  const window: { _marveen?: { agentId: string } } = opts.loaded ? { _marveen: { agentId: opts.loaded } } : {}
  const cards: Array<{ url: string; body: Record<string, unknown> }> = []
  const ensureMarveenLoaded = async () => { if (!window._marveen && opts.server) window._marveen = { agentId: opts.server } }
  const handler = new Function(
    'window', 'confirmDialog', 't', 'changes', 'createBtn', 'fetch', 'showToast', 'ensureMarveenLoaded',
    `${MAIN_AGENT_ID_SRC}; return ${HANDLER}`,
  )(
    window, async () => opts.confirmed ?? true, (k: string) => k, CHANGES, { disabled: false, textContent: '' },
    async (url: string, init: { body: string }) => { 
      const body = JSON.parse(init.body), said = opts.answer?.(body) ?? { status: 200 }
      cards.push({ url, body })
      return { ok: said.status === 200, status: said.status, json: async () => ({ reason: said.reason }) }
    },
    () => {}, ensureMarveenLoaded,
  ) as () => Promise<void>
  await handler()
  return cards
}

describe('the cards of the suggested model changes', () => {
  it('go to the install\'s main agent, one planned card per change', async () => {
    const cards = await clickCreate({ loaded: 'zoe' })
    expect(cards.map(c => [c.url, c.body.assignee, c.body.status])).toEqual([
      ['/api/kanban', 'zoe', 'planned'],
      ['/api/kanban', 'zoe', 'planned'],
    ])
  })

  it('a main agent not loaded yet is loaded first, so the fallback name never gets the cards', async () => {
    expect((await clickCreate({ server: 'zoe' })).map(c => c.body.assignee)).toEqual(['zoe', 'zoe'])
  })

  it('an install whose main agent is marveen keeps getting them', async () => {
    expect((await clickCreate({ loaded: 'marveen' })).map(c => c.body.assignee)).toEqual(['marveen', 'marveen'])
  })

  it('where the role table keeps a card from the main agent, it goes in without an owner; any other refusal stands', async () => {
    const answer = (reason: string) => (body: Record<string, unknown>) => (body.assignee ? { status: 409, reason } : { status: 200 })
    expect((await clickCreate({ loaded: 'zoe', answer: answer('role_refused') })).map(c => c.body.assignee)).toEqual(['zoe', undefined, 'zoe', undefined])
    expect((await clickCreate({ loaded: 'zoe', answer: answer('other') })).map(c => c.body.assignee)).toEqual(['zoe', 'zoe'])
  })

  it('a refused question makes no card', async () => {
    expect(await clickCreate({ loaded: 'zoe', confirmed: false })).toEqual([])
  })
})
