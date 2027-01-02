// Why an agent did not start on Gromzo: mxd's dash status names the reasons (agent_stops), the server checks them
// (gromzo-agents.ts agentStopsOf), and the Gromzo card says them. The page's own functions of web/app.js run here, with the
// real dictionaries and a small hand-made DOM.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { agentStopsOf, statusFactsOf } from '../web/gromzo-agents.js'

const ROOT = join(import.meta.dirname, '..', '..')
const APP = readFileSync(join(ROOT, 'web', 'app.js'), 'utf-8')

const one = (slug: string, code: string, other: string | null = null) => ({ slug, code, other, all: false })
const every = (slug: string | null, code: string) => ({ slug, code, other: null, all: true })

describe('agentStopsOf: what of the status passes', () => {
  const of = (agent_stops: unknown) => agentStopsOf({ ok: true, agent_stops })

  it('each reason, and whom it stops', () => {
    expect(of([{ slug: 'samu', code: 'alt_slug_held' }])).toEqual([one('samu', 'alt_slug_held')])
    expect(of([{ slug: 'samu', code: 'alt_slug_local', other: 'samu-563b35a' }])).toEqual([one('samu', 'alt_slug_local', 'samu-563b35a')])
    expect(of([{ slug: 'samu', code: 'both_slugs_held' }])).toEqual([every('samu', 'both_slugs_held')])
    expect(of([{ code: 'agent_ids_unreadable' }])).toEqual([every(null, 'agent_ids_unreadable')])
    expect(of([{ code: 'agent_ids_unwritable' }])).toEqual([every(null, 'agent_ids_unwritable')])
  })

  it('a code not known here: the named agent only, and all of them when none is named', () => {
    expect(of([{ slug: 'samu', code: 'new_reason' }])).toEqual([one('samu', 'new_reason')])
    expect(of([{ code: 'new_reason' }])).toEqual([every(null, 'new_reason')])
    expect(of([{ slug: null, code: 'new_reason' }])).toEqual([every(null, 'new_reason')])
  })

  it('no field (an older mxd, or nothing to say) and a field of another shape: nothing', () => {
    expect(agentStopsOf({ ok: true })).toEqual([])
    for (const bad of [null, 'x', {}, 7, []]) expect(of(bad)).toEqual([])
  })

  it('a malformed item is dropped and the good one beside it stays', () => {
    const good = { slug: 'zara', code: 'alt_slug_held' }
    for (const bad of [null, 7, 'x', {}, { slug: 'samu' }, { slug: '../x', code: 'alt_slug_held' }, { slug: 7, code: 'alt_slug_held' }, { slug: 'Samu', code: 'alt_slug_held' },
      { slug: 'samu', code: '<b>' }, { slug: 'samu', code: 'Alt' }, { slug: 'samu', code: '' }, { slug: 'samu', code: 'a'.repeat(41) }, { slug: 'samu', code: 7 }]) {
      expect(of([bad, good]), JSON.stringify(bad)).toEqual([one('zara', 'alt_slug_held')])
    }
  })

  it('a malformed other agent does not take the reason with it', () => {
    for (const other of ['../x', 7, null, 'Bad']) expect(of([{ slug: 'samu', code: 'alt_slug_local', other }])).toEqual([one('samu', 'alt_slug_local')])
  })

  it('beside the held list, not from it: missing or left from an earlier start, the reason is the same', () => {
    const stop = [{ slug: 'samu', code: 'both_slugs_held' }]
    for (const extra of [{}, { held_agents: ['zara'] }, { agents: { running: null } }, { agents: { running: [] } }]) {
      expect(statusFactsOf({ ok: true, ...extra, agent_stops: stop }).stops).toEqual([every('samu', 'both_slugs_held')])
    }
  })
})

// A function of web/app.js by its first line, to its closing brace.
function cut(head: string, from = 0): string {
  const start = APP.indexOf(head, from)
  if (start < 0) throw new Error(`not in web/app.js: ${head}`)
  let depth = 0
  for (let i = APP.indexOf('{', start); i < APP.length; i++) {
    if (APP[i] === '{') depth++
    else if (APP[i] === '}' && --depth === 0) return APP.slice(start, i + 1)
  }
  throw new Error(`unbalanced: ${head}`)
}

function dictionary(lang: 'hu' | 'en'): Record<string, string> {
  const window = { _i18n: {} as Record<string, Record<string, string>> }
  vm.runInNewContext(readFileSync(join(ROOT, 'web', 'lang', `${lang}.js`), 'utf-8'), { window })
  return window._i18n[lang]!
}

type Stop = ReturnType<typeof agentStopsOf>[number]
type Row = Record<string, unknown> & { slug: string }
interface El { tag: string, className: string, textContent: string, hidden: boolean, dataset: Record<string, string>, children: El[], append: (...c: El[]) => void,
  replaceChildren: (...c: El[]) => void, setAttribute: () => void, addEventListener: () => void }
const el = (tag: string): El => {
  const e: El = { tag, className: '', textContent: '', hidden: true, dataset: {}, children: [], append: (...c) => { e.children.push(...c) },
    replaceChildren: (...c) => { e.children = c }, setAttribute: () => {}, addEventListener: () => {} }
  return e
}
const all = (e: El): El[] => [e, ...e.children.flatMap(all)]

/** The card's list code with this page state: setList as a load calls it, then what stands above the list and in each row. */
function page(lang: 'hu' | 'en') {
  const dict = dictionary(lang)
  const stopsEl = el('div'), listEl = el('ul')
  const ctx = vm.createContext({
    t: (key: string, params: Record<string, unknown> = {}) => (dict[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => (params[k] != null ? String(params[k]) : `{${k}}`)),
    document: { createElement: el, activeElement: null }, stopsEl, listEl, local: new Map(), Date, nameFieldShown: () => false,
  })
  const inside = APP.indexOf('function setupGromzoAgents()')
  vm.runInContext(["let rows = [], stops = [], mxd = 'ok'", cut('function heldIsNow()', inside), cut('function gromzoTopStops('), cut('function gromzoRowStop('), cut('function gromzoReapproveHelps('), cut('function gromzoStopText('),
    cut('function mainStateOf(row)', inside), cut('function stateOf(row)', inside), cut('function setList(', inside), cut('function render()', inside)].join('\n'), ctx)
  return {
    dict,
    load(rows: Row[], stops: Stop[]) {
      Object.assign(ctx, { nextRows: rows, nextStops: stops })
      vm.runInContext('setList(nextRows, nextStops)', ctx)
      return {
        top: stopsEl.hidden ? null : stopsEl.children.map((p) => p.textContent),
        states: listEl.children.map((li) => li.children[0]!.children[1]!).map((s) => ({ cls: s.className.replace(/^gromzo-agent-state ?/, ''), text: s.textContent })),
        buttons: listEl.children.map((li) => all(li).filter((e) => e.tag === 'button').map((b) => b.textContent)),
      }
    },
  }
}
const row = (slug: string, over: object = {}): Row => ({ slug, name: slug[0]!.toUpperCase() + slug.slice(1), main: false, gromzo: true, held: false, pendingUntil: null, ...over })

for (const lang of ['hu', 'en'] as const) {
  describe(`the Gromzo card, ${lang}`, () => {
    const p = page(lang)
    const text = (key: string, params: Record<string, string>) => p.dict[`gromzo.agents.stop.${key}`]!.replace(/\{(\w+)\}/g, (_, k) => params[k] ?? 'MISSING')
    const team = [row('marveen', { main: true, mainLaunch: 'running' }), row('samu'), row('samu-563b35a', { name: 'Samu iroda' }), row('zara')]
    const said = (key: string) => p.dict[`gromzo.agents.${key}`]!
    const stopped = { cls: 'is-warn', text: said('state.on_stopped') }
    const again = said('btn.reapprove'), off = said('btn.off')

    it('no reason: nothing above the list, and the rows are as before', () => {
      const v = p.load([...team, row('abel', { held: true })], [])
      expect(v.top).toBeNull()
      expect(v.states.map((s) => s.text)).toEqual([said('main.running'), said('state.on'), said('state.on'), said('state.on'), said('state.held')])
      expect(v.buttons[4]).toEqual([again, off])
    })

    it('no new approval is offered where it cannot help, and the switch-off stays', () => {
      const rows = team.map((r) => r.slug === 'samu' ? { ...r, held: true } : r)
      for (const stop of [one('samu', 'alt_slug_held'), every('samu', 'both_slugs_held')]) expect(p.load(rows, [stop]).buttons[1], stop.code).toEqual([off])
      for (const stop of [one('samu', 'alt_slug_local', 'samu-563b35a'), one('samu', 'new_reason'), one('zara', 'alt_slug_held'), every('zara', 'both_slugs_held'), every(null, 'agent_ids_unwritable')]) {
        expect(p.load(rows, [stop]).buttons[1], `${stop.slug} ${stop.code}`).toEqual([again, off])
      }
    })

    it('no agent starts: no row is green, the main agent\'s neither', () => {
      for (const stop of [every('zara', 'both_slugs_held'), every(null, 'agent_ids_unreadable'), every(null, 'agent_ids_unwritable'), every(null, 'new_reason')]) {
        expect(p.load(team, [stop]).states, stop.code).toEqual([stopped, stopped, stopped, stopped])
      }
      expect(p.load(team, [one('zara', 'alt_slug_held')]).states.slice(0, 3).map((s) => s.cls), 'only one is out').toEqual(['is-on', 'is-on', 'is-on'])
    })

    it('no agent starts: a row with its own error, a waiting one and one switched off stay', () => {
      const rows = [row('marveen', { main: true, mainLaunch: 'restart_waiting' }), row('samu', { needsReauth: true }), row('zara', { gromzo: false }), row('abel', { held: true }),
        row('geri', { channelDown: true }), row('bence', { pendingUntil: Date.now() + 60_000 })]
      const stay = p.load(rows, []).states
      expect(stay.map((s) => s.cls)).toEqual(['is-pending', 'is-error', '', 'is-error', 'is-error', 'is-pending'])
      expect(p.load(rows, [every(null, 'agent_ids_unwritable')]).states).toEqual(stay)
    })

    it('the agent that is there twice: not the held sentence, which asks for a new approval', () => {
      const twice = (r: Row) => p.load([r], [every(r.slug, 'both_slugs_held')]).states[0]
      expect(twice(row('samu', { held: true }))).toEqual(stopped)
      expect(twice(row('samu', { held: true, gromzo: false }))).toEqual(stopped)
      expect(twice(row('marveen', { main: true, held: true, mainLaunch: 'held' }))).toEqual(stopped)
      expect(twice(row('samu', { held: true, needsReauth: true }))?.text, 'its own error first').toBe(said('state.needs_login'))
      expect(twice(row('marveen', { main: true, held: true, mainLaunch: 'restart_failed' }))?.text).toBe(said('main.restart_failed'))
    })

    it('one agent is stopped: its own row says why instead of the held sentence, by the shown names', () => {
      const rows = team.map((r) => r.slug === 'samu' ? { ...r, held: true } : r)
      const held = p.load(rows, [one('samu', 'alt_slug_held')])
      expect(held.top).toBeNull()
      expect(held.states[1]).toEqual({ cls: 'is-error', text: text('alt_slug_held', { agent: 'Samu', code: 'alt_slug_held' }) })
      expect(held.states[3]!.text).toBe(p.dict['gromzo.agents.state.on'])
      const local = p.load(rows, [one('samu', 'alt_slug_local', 'samu-563b35a')])
      expect(local.states[1]!.text).toBe(text('alt_slug_local', { agent: 'Samu', other: 'Samu iroda', code: 'alt_slug_local' }))
    })

    it('the main agent gets its own sentence where a new agent is no way out', () => {
      const v = p.load(team, [one('marveen', 'alt_slug_local', 'zara')])
      expect(v.states[0]).toEqual({ cls: 'is-error', text: text('alt_slug_local_main', { agent: 'Marveen', other: 'Zara', code: 'alt_slug_local' }) })
    })

    it('no agent starts: said above the list, one line for each reason', () => {
      const v = p.load(team, [every('samu', 'both_slugs_held'), every('zara', 'both_slugs_held')])
      expect(v.top).toEqual([
        text('both_slugs_held', { agent: 'Samu', code: 'both_slugs_held' }), text('both_slugs_held', { agent: 'Zara', code: 'both_slugs_held' })])
      expect(v.states[1], 'said once, not in the row too').toEqual(stopped)
      for (const code of ['agent_ids_unreadable', 'agent_ids_unwritable']) expect(p.load(team, [every(null, code)]).top).toEqual([text(code, { code })])
    })

    it('all stopped and one agent beside it: both are said, each in its place', () => {
      const v = p.load(team, [every(null, 'agent_ids_unwritable'), one('samu', 'alt_slug_held')])
      expect(v.top).toEqual([text('agent_ids_unwritable', { code: 'agent_ids_unwritable' })])
      expect(v.states[1]!.text).toBe(text('alt_slug_held', { agent: 'Samu', code: 'alt_slug_held' }))
    })

    it('an agent the list does not have: above the list, by its id', () => {
      expect(p.load(team, [one('gone', 'alt_slug_held')]).top).toEqual([text('alt_slug_held', { agent: 'gone', code: 'alt_slug_held' })])
    })

    it('a code not known here, or a known one without what its sentence names: the general sentence', () => {
      expect(p.load(team, [one('samu', 'constructor')]).states[1]!.text).toBe(text('general_one', { agent: 'Samu', code: 'constructor' }))
      expect(p.load(team, [one('samu', 'alt_slug_local')]).states[1]!.text).toBe(text('general_one', { agent: 'Samu', code: 'alt_slug_local' }))
      for (const code of ['new_reason', 'alt_slug_held', 'both_slugs_held']) expect(p.load(team, [every(null, code)]).top).toEqual([text('general_all', { code })])
    })

    it('the reason is gone from the next answer, or the load failed: it is gone from the card', () => {
      const stops = [every(null, 'agent_ids_unreadable'), one('samu', 'alt_slug_held')]
      expect(p.load(team, stops).top).toHaveLength(1)
      const after = p.load(team, [])
      expect(after.top).toBeNull()
      expect(after.states[1]!.text).toBe(p.dict['gromzo.agents.state.on'])
      p.load(team, stops)
      expect(p.load([], []).top).toBeNull()
    })

    it('every sentence is there, names the code, and has no dash characters', () => {
      for (const key of ['alt_slug_held', 'alt_slug_local', 'alt_slug_local_main', 'both_slugs_held', 'agent_ids_unreadable', 'agent_ids_unwritable', 'general_one', 'general_all']) {
        const s = p.dict[`gromzo.agents.stop.${key}`]
        expect(s, key).toContain('({code})')
        expect(s, key).not.toMatch(/[–—]/)
      }
    })
  })
}

describe('the card is wired to the answer', () => {
  it('a load hands the reasons on, and both failure branches clear them', () => {
    const load = cut('async function loadAgents(quiet = false)', APP.indexOf('function setupGromzoAgents()'))
    expect(load).toContain('setList(loaded, body.stops || [], body.mxd)')
    expect(load.match(/setList\(\[\], \[\]\)/g)).toHaveLength(2)
    expect(readFileSync(join(ROOT, 'web', 'index.html'), 'utf-8')).toContain('id="gromzoAgentsStops" role="alert" hidden></div>')
  })
})
