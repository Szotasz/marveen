// UNSAVEDSECTIONS1230: the agent's and the card's details are saved part by part. Closing them with a change asks with
// the names of the changed parts and can save them. Before, the question offered only to close without saving, it did
// not see a list, a checkbox or a number, and it did not see a text on a tab that was not shown: a CLAUDE.md edited on
// the Settings tab was lost without a word when the window was closed from the Overview tab.
// The shipped functions run here, cut out of web/app.js, against a small fake window.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const read = (p: string) => readFileSync(new URL(`../../web/${p}`, import.meta.url), 'utf-8')
const APP = read('app.js')
const HTML = read('index.html')
const LANG = (() => {
  const window: { _i18n?: Record<string, Record<string, string>> } = {}
  new Function('window', `${read('lang/hu.js')}\n${read('lang/en.js')}`)(window)
  return window._i18n!
})()
function fn(name: string): string {
  const m = new RegExp(`\\n(?:async )?function ${name}\\(`).exec(APP)
  if (!m) throw new Error(`${name} is not in web/app.js`)
  return APP.slice(m.index + 1, APP.indexOf('\n}\n', m.index) + 2)
}
const SRC = ['openModal', 'overlayHasUnsavedInput', 'unsavedInputFields', 'unsavedChoiceFields', 'unsavedFieldValue', 'addOverlaySection',
  'wireSectionSave', 'sectionFields', 'sectionValues', 'sectionChanged', 'confirmUnsavedInputClose', 'requestOverlayClose'].map(fn).join('\n')

type Answer = boolean | 'alt'
type Save = () => Promise<unknown>
interface Field { id: string; type: string; value: string; checked?: boolean; offsetParent: object | null }
interface Section { label: () => string; fields: string; save: Save; draft?: boolean; restarts?: () => boolean }
interface Ev { target?: unknown; preventDefault?: () => void }

const field = (id: string, value = '', extra: Partial<Field> = {}): Field => ({ id, type: 'text', value, offsetParent: {}, ...extra })

function setup(fields: Field[], answers: Answer[] = []) {
  const on: Record<string, Array<(e: Ev) => unknown>> = {}
  const listen = (type: string, f: (e: Ev) => unknown) => { (on[type] ??= []).push(f) }
  const fire = (type: string, target?: unknown) => { for (const f of on[type] ?? []) f({ target }) }
  const overlay: Record<string, unknown> = {
    classList: { add() {}, remove() {}, contains: () => true },
    addEventListener: listen,
    // '#a, #b' picks by id; the guard's own selectors pick by type.
    querySelectorAll: (sel: string) => sel.startsWith('#')
      ? fields.filter((f) => sel.split(', ').includes(`#${f.id}`))
      : fields.filter((f) => sel.includes(`"${f.type}"`) || sel.includes(f.type)),
  }
  const buttons: Record<string, { tagName: string; addEventListener: (t: string, f: (e: Ev) => void) => void; go: (type: string) => boolean }> = {}
  const button = (id: string) => {
    const l: Record<string, (e: Ev) => void> = {}
    return buttons[id] ??= {
      tagName: id.endsWith('Form') ? 'FORM' : 'BUTTON', addEventListener: (type, f) => { l[type] = f },
      go: (type) => { let stopped = false; l[type]?.({ preventDefault: () => { stopped = true } }); return stopped },
    }
  }
  const asked: string[] = []
  let closed = 0
  const api = new Function('document', 'confirmDialog', 'closeModal', 't', `${SRC}\nreturn { openModal, addOverlaySection, wireSectionSave, requestOverlayClose, confirmUnsavedInputClose }`)(
    { body: { style: {} }, getElementById: button },
    async (q: { message: string; alt?: unknown }) => { asked.push((q.alt ? '3: ' : '2: ') + q.message); return answers.shift() ?? false },
    () => { closed++ },
    (k: string, p?: { list?: string; name?: string }) => p?.list ?? (p?.name ? `${p.name} (restarts)` : k),
  )
  overlay._closeCheck = () => api.confirmUnsavedInputClose(overlay)
  return {
    asked, buttons, closed: () => closed, open: () => api.openModal(overlay),
    add: (s: Section) => api.addOverlaySection(overlay, s) as Section,
    wire: (id: string, label: string, sel: string, save: Save) => api.wireSectionSave(overlay, id, () => label, sel, save),
    close: () => api.requestOverlayClose(overlay) as Promise<void>,
    /** The user edits a field: the browser reports the click into it first, then the new value. */
    edit: (f: Field, value: string | boolean) => {
      fire('pointerdown', f)
      if (typeof value === 'boolean') f.checked = value; else f.value = value
      fire('input', f)
    },
  }
}
const OLD = '2: common.confirm.unsaved'
const tick = () => new Promise((r) => setTimeout(r, 0))

describe('which parts count as changed', () => {
  it('a text on a tab that is not shown', async () => {
    const md = field('md', 'old', { offsetParent: null })
    const w = setup([md])
    w.add({ label: () => 'CLAUDE.md', fields: '#md', save: async () => true })
    w.open()
    w.edit(md, 'new')
    await w.close()
    expect([w.asked, w.closed()]).toEqual([['3: CLAUDE.md'], 0])
  })

  it.each([
    ['a list', field('f', 'a', { type: 'select' }), 'b', 'a'],
    ['a checkbox', field('f', 'on', { type: 'checkbox', checked: false }), true, false],
    ['a radio button', field('f', 'x', { type: 'radio', checked: false }), true, false],
    ['a number', field('f', '20', { type: 'number' }), '30', '20'],
    ['a text that was deleted', field('f', 'old'), '', 'old'],
  ])('%s; set back to what it was, it does not', async (_what, f, changed, back) => {
    const w = setup([f])
    w.add({ label: () => 'Part', fields: '#f', save: async () => true })
    w.open()
    w.edit(f, changed)
    await w.close()
    expect(w.asked).toEqual(['3: Part'])
    w.edit(f, back)
    await w.close()
    expect([w.asked.length, w.closed()]).toEqual([1, 1])
  })

  it('not what the page fills in after the window opened', async () => {
    const f = field('f')
    const w = setup([f])
    w.add({ label: () => 'Part', fields: '#f', save: async () => true })
    w.open()
    f.value = 'loaded later'
    await w.close()
    expect([w.asked, w.closed()]).toEqual([[], 1])
    // And the first edit is measured against the loaded value.
    w.edit(f, 'mine')
    w.edit(f, 'loaded later')
    await w.close()
    expect(w.asked).toEqual([])
  })

  it('not an edit of the agent that was open before', async () => {
    const f = field('f', 'one')
    const w = setup([f])
    w.add({ label: () => 'Part', fields: '#f', save: async () => true })
    w.open()
    w.edit(f, 'edited')
    f.value = 'two'
    w.open()
    await w.close()
    expect(w.asked).toEqual([])
  })

  it('a draft (a comment) while it holds text, wherever that came from', async () => {
    const c = field('c')
    const w = setup([c])
    w.add({ label: () => 'Comments', fields: '#c', draft: true, save: async () => true })
    w.open()
    c.value = '  '
    await w.close()
    c.value = 'half a comment'
    w.open()
    await w.close()
    expect(w.asked).toEqual(['3: Comments'])
    c.offsetParent = null
    await w.close()
    expect([w.asked.length, w.closed()]).toEqual([1, 2])
  })
})

/** Three parts, the first two changed; the first one restarts the agent. */
function agent(answers: Answer[], results: Record<string, unknown> = {}) {
  const [model, md, soul, token] = [field('model', 'a'), field('md', 'a'), field('soul', 'a'), field('token')]
  const w = setup([model, md, soul, token], answers)
  const saved: string[] = []
  const save = (name: string) => async () => { saved.push(name); return name in results ? results[name] : true }
  w.add({ label: () => 'Model', fields: '#model', restarts: () => true, save: save('model') })
  w.add({ label: () => 'CLAUDE.md', fields: '#md', save: save('md') })
  w.add({ label: () => 'SOUL.md', fields: '#soul', save: save('soul') })
  w.open()
  w.edit(model, 'b')
  w.edit(md, 'b')
  return { ...w, saved, token }
}

describe('the answers', () => {
  it('Save saves the changed parts only, the one that restarts the agent last and named so, then closes', async () => {
    const w = agent([true])
    await w.close()
    expect(w.asked).toEqual(['3: CLAUDE.md, Model (restarts)'])
    expect([w.saved, w.closed()]).toEqual([['md', 'model'], 1])
  })

  it.each([['refused', undefined], ['answered with false', false]])('a save that was %s keeps the window open, and the rest is not started', async (_what, result) => {
    const w = agent([true, false], { md: result })
    await w.close()
    expect([w.saved, w.closed()]).toEqual([['md'], 0])
    await w.close()
    expect(w.asked[1]).toBe('3: CLAUDE.md, Model (restarts)')
  })

  it('Cancel keeps the window and saves nothing', async () => {
    const w = agent([false])
    await w.close()
    expect([w.saved, w.closed()]).toEqual([[], 0])
  })

  it('Discard closes and saves nothing', async () => {
    const w = agent(['alt'])
    await w.close()
    expect([w.saved, w.closed(), w.asked.length]).toEqual([[], 1, 1])
  })

  it('Discard empties a draft, so the next card does not open with it', async () => {
    const c = field('c', 'half a comment')
    const w = setup([c], ['alt'])
    w.add({ label: () => 'Comments', fields: '#c', draft: true, save: async () => true })
    await w.close()
    expect([c.value, w.closed()]).toEqual(['', 1])
  })

  it('a text that has no save (a channel token) still gets the old question, also after a Save', async () => {
    const w = agent([true, false])
    w.token.value = 'xoxb'
    await w.close()
    expect([w.asked, w.saved, w.closed()]).toEqual([['3: CLAUDE.md, Model (restarts)', OLD], ['md', 'model'], 0])
    await w.close()
    expect(w.asked[2]).toBe(OLD)
  })
})

describe('the button of a part', () => {
  it('saves it, and closing no longer asks; a new change does', async () => {
    const f = field('f', 'a')
    const w = setup([f])
    w.wire('btn', 'Part', '#f', async () => true)
    w.open()
    w.edit(f, 'b')
    w.buttons.btn.go('click')
    await tick()
    await w.close()
    expect([w.asked, w.closed()]).toEqual([[], 1])
    w.edit(f, 'c')
    await w.close()
    expect(w.asked).toEqual(['3: Part'])
  })

  it('a save that empties its own field (an API key) leaves nothing to ask about', async () => {
    const key = field('key')
    const w = setup([key])
    w.wire('btn', 'Login', '#key', async () => { key.value = ''; return true })
    w.open()
    key.value = 'loaded'
    w.edit(key, 'sk-test')
    w.buttons.btn.go('click')
    await tick()
    await w.close()
    expect([w.asked, w.closed()]).toEqual([[], 1])
  })

  it('what is typed while the save runs is not saved yet; typed back to what was sent, it is', async () => {
    const f = field('f', 'a')
    const w = setup([f])
    let done = (_ok: boolean) => {}
    w.wire('btn', 'Part', '#f', () => new Promise((r) => { done = r }))
    w.open()
    w.edit(f, 'b')
    w.buttons.btn.go('click')
    w.edit(f, 'bc')
    done(true)
    await tick()
    await w.close()
    expect(w.asked).toEqual(['3: Part'])
    w.edit(f, 'b')
    await w.close()
    expect([w.asked.length, w.closed()]).toEqual([1, 1])
  })

  it('and the question start one save, not two', async () => {
    const c = field('c', 'a comment')
    const w = setup([c], [true])
    let runs = 0
    let done = (_ok: boolean) => {}
    const s = w.add({ label: () => 'Comments', fields: '#c', draft: true, save: async () => { runs++; const ok = await new Promise<boolean>((r) => { done = r }); c.value = ''; return ok } })
    void s.save()
    const closing = w.close()
    await tick()
    done(true)
    await closing
    expect([runs, w.closed()]).toEqual([1, 1])
  })

  it('what is typed while that save runs is saved too: the question does not take the older text for it', async () => {
    const f = field('f', 'old')
    const w = setup([f], [true])
    const sent: string[] = []
    let done = (_ok: boolean) => {}
    w.wire('btn', 'SOUL.md', '#f', () => { sent.push(f.value); return new Promise((r) => { done = r }) })
    w.open()
    w.edit(f, 'A')
    w.buttons.btn.go('click')
    w.edit(f, 'B')
    const closing = w.close()
    await tick()
    done(true)
    await tick()
    expect([sent, w.closed()]).toEqual([['A', 'B'], 0])
    done(true)
    await closing
    expect([w.asked, sent, w.closed()]).toEqual([['3: SOUL.md'], ['A', 'B'], 1])
  })

  it.each([
    ['refused', false, 'B', ['A', 'B']],
    ['overtaken by more typing', true, 'C', ['A', 'B']],
  ])('and when that second save is %s, the window stays open', async (_what, ok, last, saves) => {
    const f = field('f', 'old')
    const w = setup([f], [true, false])
    const sent: string[] = []
    let done = (_ok: boolean) => {}
    w.wire('btn', 'SOUL.md', '#f', () => { sent.push(f.value); return new Promise((r) => { done = r }) })
    w.open()
    w.edit(f, 'A')
    w.buttons.btn.go('click')
    w.edit(f, 'B')
    const closing = w.close()
    await tick()
    done(true)
    await tick()
    if (last !== 'B') w.edit(f, last)
    done(ok)
    await closing
    expect([sent, f.value, w.closed()]).toEqual([saves, last, 0])
    await w.close()
    expect(w.asked).toEqual(['3: SOUL.md', '3: SOUL.md'])
  })

  it('a part changed while the others are saved keeps the window open', async () => {
    const [md, soul] = [field('md', 'a'), field('soul', 'a')]
    const w = setup([md, soul], [true, false])
    w.add({ label: () => 'CLAUDE.md', fields: '#md', save: async () => { w.edit(soul, 'b'); return true } })
    w.add({ label: () => 'SOUL.md', fields: '#soul', save: async () => true })
    w.open()
    w.edit(md, 'b')
    await w.close()
    expect(w.closed()).toBe(0)
    await w.close()
    expect(w.asked).toEqual(['3: CLAUDE.md', '3: SOUL.md'])
  })

  it('a form is saved on submit, without the browser sending it', () => {
    const w = setup([field('f')])
    let runs = 0
    w.wire('nameForm', 'Name', '#f', async () => { runs++; return true })
    expect(w.buttons.nameForm.go('submit')).toBe(true)
    expect(runs).toBe(1)
  })
})

/** The save of a part as the page has it, on a fake server that answers when told to. */
function real(start: string, end: string, f: Field, env: Record<string, unknown> = {}) {
  const i = APP.indexOf(start)
  expect(i, start).toBeGreaterThan(-1)
  const code = APP.slice(APP.indexOf('async () => {', i), APP.indexOf(end, i) + end.indexOf('}') + 1)
  const sent: string[] = []
  let answer = (_status: number) => {}
  const names = {
    currentAgent: { name: 'a' }, card: { id: 'c' }, newForm: { style: { display: '' } }, kanbanAllLabels: [], selectedColor: '#fff',
    titleInput: f, newNameInput: f, t: (k: string) => k, showToast() {}, loadKanban() {}, renderCardLabelsSection() {},
    document: { getElementById: (id: string) => (id === f.id ? f : { value: 'author', focus() {} }) },
    fetch: (url: string, o: { body: string }) => {
      if (url.endsWith('/labels') && url !== '/api/kanban/labels') return Promise.resolve({ ok: true })
      sent.push(o.body)
      return new Promise((r) => { answer = (status) => r({ ok: status < 400, status, json: async () => ({ id: 'n' }) }) })
    },
    ...env,
  }
  const save = new Function(...Object.keys(names), `return ${code}`)(...Object.values(names)) as Save
  return { save, sent, answer: async (status: number) => { answer(status); await tick(); await tick() } }
}

describe('the real saves', () => {
  it.each([['saveClaudeMdBtn', 'editClaudeMd'], ['saveSoulMdBtn', 'editSoulMd'], ['saveMcpJsonBtn', 'editMcpJson']])(
    '%s counts as saved only once the server took it', async (btn, id) => {
      const f = field(id, 'old')
      const w = setup([f])
      const r = real(`wireSectionSave(agentDetailOverlay, '${btn}'`, '\n})\n', f)
      w.wire(btn, 'Part', `#${id}`, r.save)
      w.open()
      w.edit(f, 'new')
      w.buttons[btn].go('click')
      await w.close()
      expect(w.asked.length, 'while the request runs').toBe(1)
      await r.answer(500)
      await w.close()
      expect(w.asked.length, 'after a refusal').toBe(2)
      w.buttons[btn].go('click')
      await r.answer(200)
      await w.close()
      expect([w.asked.length, w.closed(), r.sent.length]).toEqual([2, 1, 2])
    })

  const DRAFTS: Array<[string, string]> = [['a comment', 'commentContent'], ['a subtask', 'newSubtaskTitle'], ['a label', 'cardLabelNewName']]
  it.each(DRAFTS)('%s: the field is emptied when it holds what was sent', async (_what, id) => {
    const f = field(id, ' A ')
    const r = real(`fields: '#${id}'`, id === 'newSubtaskTitle' ? '\n      } })' : '\n  } })', f)
    const saving = r.save()
    await r.answer(200)
    expect([await saving, f.value]).toEqual([true, ''])
  })

  it.each(DRAFTS)('%s: what was typed while the request ran stays, and Save at closing sends that too', async (_what, id) => {
    const f = field(id, 'A')
    const form = { style: { display: '' } }
    const r = real(`fields: '#${id}'`, id === 'newSubtaskTitle' ? '\n      } })' : '\n  } })', f, { newForm: form })
    const w = setup([f], [true])
    const s = w.add({ label: () => 'Part', fields: `#${id}`, draft: true, save: r.save })
    w.open()
    void s.save()
    f.value = 'B'
    const closing = w.close()
    await tick()
    await r.answer(200)
    expect([f.value, form.style.display, w.closed()]).toEqual(['B', '', 0])
    await r.answer(200)
    await closing
    expect([r.sent.map((b) => /"(?:content|title|name)":"(\w)"/.exec(b)?.[1]), f.value, w.closed()]).toEqual([['A', 'B'], '', 1])
  })
})

describe('the two windows', () => {
  const wired = [...APP.matchAll(/^wireSectionSave\(agentDetailOverlay, '(\w+)', \(\) => (.*?), '(.*?)', (?:async \(\) => \{\n([\s\S]*?)\n\}(?:, \{.*\})?|(\w+))\)$/gm)]
    .map(([, id, label, fields, body, named]) => ({ id, label, fields, body: body ?? fn(named) }))
  const added = [...APP.matchAll(/addOverlaySection\((\w+), \{ label: \(\) => (.*?), fields: '(.*?)'(.*)$/gm)]
    .map(([, overlay, label, fields, rest]) => ({ overlay, label, fields, rest }))

  it('every "save this part" button of the agent window has its part, so a new one is not forgotten', () => {
    const buttons = [...HTML.matchAll(/class="[^"]*agent-save-section[^"]*" id="(\w+)"/g)].map((m) => m[1])
    expect(buttons.length).toBeGreaterThan(14)
    const known = wired.map((s) => s.id)
    // "Save and restart" of the main agent restarts it, so it stays a deliberate press.
    expect(buttons.filter((b) => !known.includes(b))).toEqual(['mainAuthApplyBtn'])
    // And the button runs the save of its part: with a listener of its own, closing asked about what it had just saved.
    for (const b of known) expect(APP, b).not.toContain(`getElementById('${b}').addEventListener(`)
  })

  it('their fields are on the page, their names are translated, and each save says when it went through', () => {
    for (const s of [...wired, ...added]) {
      for (const one of s.fields.split(', ')) {
        const m = /^#(\w+)(?: (?:input|select))?$|^input\[name="(\w+)"\]$/.exec(one)!
        expect(HTML, one).toContain(m[1] ? `id="${m[1]}"` : `name="${m[2]}"`)
      }
      const key = /^t\('(.*)'\)$/.exec(s.label)?.[1]
      if (key) for (const l of ['hu', 'en']) expect(LANG[l][key], `${l} ${key}`).toBeTruthy()
    }
    for (const s of wired) expect(s.body, s.id).toContain('return true')
  })

  it('the card: comment, subtask and label; the refresh, which opens the window again, is the button\'s', () => {
    const card = added.filter((s) => s.overlay === 'cardDetailOverlay')
    expect(card.map((s) => s.fields)).toEqual(['#cardLabelNewName', '#commentContent', '#newSubtaskTitle'])
    for (const s of card) {
      expect(s.rest).toContain('draft: true')
      const i = APP.indexOf(`fields: '${s.fields}'`)
      const body = APP.slice(i, APP.indexOf('\n', APP.indexOf('} })', i)))
      expect(body).toContain('return true')
      expect(body).not.toContain('showCardDetail(')
    }
    expect(APP).toContain("document.getElementById('addCommentBtn').onclick = async () => { if (await commentSection.save()) showCardDetail(card, true) }")
    expect(APP).toContain("document.getElementById('addSubtaskBtn').onclick = async () => { if (await subtaskSection.save()) showCardDetail(card, true) }")
    // That refresh keeps what is being written, and does not open a window that was closed in the meantime.
    const detail = fn('showCardDetail')
    expect(detail).toContain("if (!refresh) titleInput.value = ''")
    expect(detail).toContain('renderCardLabelsSection(card, refresh)')
    expect(detail).toContain("if (!refresh || cardDetailOverlay.classList.contains('active')) openModal(cardDetailOverlay)")
    expect(detail.match(/openModal\(cardDetailOverlay\)/g)).toHaveLength(1)
    expect(fn('renderCardLabelsSection')).toContain("if (!keepForm) newForm.style.display = 'none'")
  })

  it('the question is in both languages', () => {
    expect(LANG.hu['common.confirm.unsaved_sections']).toBe('Nincs elmentve: {list}. Elmented bezárás előtt?')
    expect(LANG.en['common.confirm.unsaved_sections']).toBe('Not saved: {list}. Save before closing?')
    expect(LANG.hu['common.confirm.unsaved_restarts']).toBe('{name} (az ügynök újraindul)')
    expect(LANG.en['common.confirm.unsaved_restarts']).toBe('{name} (restarts the agent)')
  })
})
