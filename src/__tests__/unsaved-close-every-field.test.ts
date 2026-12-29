// UNSAVEDALL1229: the question at closing looked only at text fields that still held text. A description that was
// emptied, another priority or assignee, a cleared date, a flipped checkbox or another project was lost without a word.
// Now every field counts in the forms that have one save of their own (card, schedule, memory) and were opened to edit
// something. A new, empty form still closes at once when only a list was turned: nothing was written into it yet.
// The shipped functions run here against a small fake form.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const HTML = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf-8')
function fn(name: string): string {
  const m = new RegExp(`\\n(?:async )?function ${name}\\(`).exec(APP)
  return m ? APP.slice(m.index + 1, APP.indexOf('\n}\n', m.index) + 2) : ''
}
const SRC = ['openModal', 'unsavedInputFields', 'unsavedChoiceFields', 'unsavedFieldValue', 'overlayHasUnsavedInput'].map(fn).join('\n')

type Field = { tag: string; type?: string; list?: boolean; value: string; checked?: boolean; offsetParent: object | null; disabled?: boolean; readOnly?: boolean }
const f = (tag: string, value: string, extra: Partial<Field> = {}): Field => ({ tag, value, offsetParent: {}, ...(tag === 'input' ? { type: 'text' } : {}), ...extra })

// The selector forms the shipped functions use: tag, [type="x"], [list], :not([list]).
function matches(el: Field, selector: string): boolean {
  return selector.split(',').some((one) => {
    const s = one.trim()
    const type = /\[type="(\w+)"\]/.exec(s)
    if (!/^(input|select|textarea)(\[type="\w+"\]|\[list\]|:not\(\[list\]\))*$/.test(s)) throw new Error(`selector not modelled: ${s}`)
    if (!s.startsWith(el.tag) || (type && el.type !== type[1])) return false
    if (s.includes(':not([list])')) return !el.list
    return !s.includes('[list]') || !!el.list
  })
}

function form(fields: Field[], ownSave = true) {
  const overlay: any = {
    classList: { add() {} },
    querySelectorAll: (sel: string) => fields.filter((x) => matches(x, sel)),
    ...(ownSave ? { _save: () => {} } : {}),
  }
  const api = new Function('document', 'announceModal', `${SRC}\nreturn { openModal, overlayHasUnsavedInput }`)({ body: { style: {} } }, () => {})
  api.openModal(overlay)
  return () => api.overlayHasUnsavedInput(overlay) as boolean
}
const card = () => ({
  title: f('input', 'Fix the login'), desc: f('textarea', 'Steps to reproduce'), project: f('input', 'web', { list: true }),
  priority: f('select', 'normal'), due: f('input', '2026-12-30', { type: 'date' }), at: f('input', '09:00', { type: 'time' }),
  secs: f('input', '30', { type: 'number' }), busy: f('input', 'on', { type: 'checkbox', checked: false }),
})

describe('editing an existing item', () => {
  it('closed as it was opened: no question', () => {
    expect(form(Object.values(card()))()).toBe(false)
  })

  it.each<[string, (c: ReturnType<typeof card>) => void]>([
    ['the text of a field deleted', (c) => { c.desc.value = '' }],
    ['a date cleared', (c) => { c.due.value = '' }],
    ['another item of a list', (c) => { c.priority.value = 'high' }],
    ['a list set to its empty item', (c) => { c.priority.value = '' }],
    ['another project', (c) => { c.project.value = 'mobile' }],
    ['the project deleted', (c) => { c.project.value = '' }],
    ['another time', (c) => { c.at.value = '10:30' }],
    ['another number', (c) => { c.secs.value = '60' }],
    ['a checkbox flipped', (c) => { c.busy.checked = true }],
  ])('%s: asks; put back, it does not', (_name, change) => {
    const c = card()
    const asks = form(Object.values(c))
    change(c)
    expect(asks()).toBe(true)
    const was = card()
    for (const k of Object.keys(c) as (keyof typeof c)[]) Object.assign(c[k], was[k])
    expect(asks()).toBe(false)
  })

  it('a hidden or a disabled field does not ask', () => {
    const c = card()
    const asks = form(Object.values(c))
    c.priority.value = 'high'; c.priority.disabled = true
    c.busy.checked = true; c.busy.offsetParent = null
    c.desc.value = ''; c.desc.offsetParent = null
    expect(asks()).toBe(false)
  })

  it('a blank typed into an empty field is no change', () => {
    const c = { ...card(), steps: f('textarea', '') }
    const asks = form(Object.values(c))
    c.steps.value = '  \n'
    expect(asks()).toBe(false)
  })
})

describe('where it stays as it was', () => {
  const empty = () => ({ title: f('input', ''), desc: f('textarea', ''), priority: f('select', 'normal'), busy: f('input', 'on', { type: 'checkbox', checked: false }) })

  it('a new form: a list alone does not ask, a typed letter does', () => {
    const c = empty()
    const asks = form(Object.values(c))
    c.priority.value = 'high'; c.busy.checked = true
    expect(asks()).toBe(false)
    c.title.value = 'H'
    expect(asks()).toBe(true)
  })

  it('a new form whose typed text was deleted again closes at once', () => {
    const c = empty()
    const asks = form(Object.values(c))
    c.title.value = 'H'; c.title.value = ''
    expect(asks()).toBe(false)
  })

  it('a window without one save of its own (an agent, the card with its comments) looks at typed text only', () => {
    const c = card()
    const asks = form(Object.values(c), false)
    c.priority.value = 'high'; c.busy.checked = true; c.desc.value = ''
    expect(asks()).toBe(false)
    c.title.value = 'Fix the logout'
    expect(asks()).toBe(true)
  })
})

// A new kind of field in one of the three forms must not fall out of the question again.
describe('the shipped forms', () => {
  it.each(['cardModalOverlay', 'scheduleModalOverlay', 'memModalOverlay'])('%s: every field a person can change is watched', (id) => {
    const from = HTML.indexOf(`id="${id}"`)
    const body = HTML.slice(from, HTML.indexOf('class="modal-overlay', from))
    const fields = [...body.matchAll(/<(input|select|textarea)\b([^>]*)>/g)].map(([, tag, attrs]) => ({
      id: /\bid="([^"]+)"/.exec(attrs)?.[1], ...f(tag, 'x', { ...(tag === 'input' ? { type: /\btype="(\w+)"/.exec(attrs)?.[1] ?? 'text' } : {}), list: /\blist="/.test(attrs) }),
    })).filter((x) => x.type !== 'hidden')
    expect(fields.length).toBeGreaterThan(3)
    for (const one of fields) {
      const asks = form([f('textarea', 'something to edit'), one])
      one.value = 'y'; one.checked = true
      expect(asks(), one.id).toBe(true)
    }
  })
})
