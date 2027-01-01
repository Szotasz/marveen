// UNSAVEDSECTIONS1230: the agent's and the card's details are saved part by part. Closing them with a change asks with
// the names of the changed parts and can save them. Before, the question offered only to close without saving, it did
// not see a list, a checkbox or a number, and it did not see a text on a tab that was not shown: a CLAUDE.md edited on
// the Settings tab was lost without a word when the window was closed from the Overview tab.
// The shipped functions run here, cut out of web/app.js, against a small fake window.
import { afterEach, describe, expect, it, vi } from 'vitest'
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
  'wireSectionSave', 'sectionFields', 'sectionValues', 'sectionChanged', 'answerInTime', 'confirmUnsavedInputClose', 'requestOverlayClose'].map(fn).join('\n')
  + /\nconst SAVE_ANSWER_MS = \d+\n/.exec(APP)![0]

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
    ask: (check: () => Promise<boolean>) => { overlay._closeCheck = check },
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

  /** A part whose save answers when told to; `sent` is what each save took. */
  function slow(answers: Answer[], value = 'X') {
    const f = field('f', value)
    const w = setup([f], answers)
    const sent: string[] = []
    let done = (_ok: boolean) => {}
    w.wire('btn', 'SOUL.md', '#f', () => { sent.push(f.value); return new Promise((r) => { done = r }) })
    w.open()
    return { ...w, f, sent, save: () => { w.buttons.btn.go('click') }, done: async (ok: boolean) => { done(ok); await tick() } }
  }

  it('closing waits for a save that is running; what it took is saved, and nothing is asked', async () => {
    const w = slow([])
    w.edit(w.f, 'A')
    w.save()
    const closing = w.close()
    await tick()
    expect([w.asked, w.closed()]).toEqual([[], 0])
    await w.done(true)
    await closing
    expect([w.asked, w.sent, w.closed()]).toEqual([[], ['A'], 1])
  })

  it('what is typed while that save runs is asked about, and Save sends it', async () => {
    const w = slow([true])
    w.edit(w.f, 'A')
    w.save()
    w.edit(w.f, 'B')
    const closing = w.close()
    await w.done(true)
    expect([w.asked, w.sent, w.closed()]).toEqual([['3: SOUL.md'], ['A', 'B'], 0])
    await w.done(true)
    await closing
    expect([w.asked.length, w.sent, w.closed()]).toEqual([1, ['A', 'B'], 1])
  })

  it('X, A, X with a late success: the server holds A, so it is asked, and Save sends X', async () => {
    const w = slow([true])
    w.edit(w.f, 'A')
    w.save()
    w.edit(w.f, 'X')
    const closing = w.close()
    await tick()
    expect([w.asked, w.closed()], 'while the save runs').toEqual([[], 0])
    await w.done(true)
    expect([w.asked, w.sent, w.closed()]).toEqual([['3: SOUL.md'], ['A', 'X'], 0])
    await w.done(true)
    await closing
    expect(w.closed()).toBe(1)
  })

  it('X, A, X with a late refusal: the server still holds X, so it closes', async () => {
    const w = slow([])
    w.edit(w.f, 'A')
    w.save()
    w.edit(w.f, 'X')
    const closing = w.close()
    await tick()
    expect(w.closed(), 'while the save runs').toBe(0)
    await w.done(false)
    await closing
    expect([w.asked, w.sent, w.closed()]).toEqual([[], ['A'], 1])
  })

  it.each([
    ['refused', false, 'B'],
    ['overtaken by more typing', true, 'C'],
  ])('when the save from the question is %s, the window stays open', async (_what, ok, last) => {
    const w = slow([true, false])
    w.edit(w.f, 'B')
    const closing = w.close()
    await tick()
    if (last !== 'B') w.edit(w.f, last)
    await w.done(ok)
    await closing
    expect([w.sent, w.f.value, w.closed()]).toEqual([['B'], last, 0])
    await w.close()
    expect(w.asked).toEqual(['3: SOUL.md', '3: SOUL.md'])
  })

  it('closing twice is one closing: one question, one save, closed once', async () => {
    const w = slow([true])
    w.edit(w.f, 'A')
    const first = w.close()
    const second = w.close()
    await tick()
    const third = w.close()
    await w.done(true)
    await Promise.all([first, second, third])
    expect([w.asked, w.sent, w.closed()]).toEqual([['3: SOUL.md'], ['A'], 1])
    w.open()
    await w.close()
    expect(w.closed(), 'and the next one closes again').toBe(2)
  })

  it('a window opened again in the meantime is not closed by the old closing, nor is its change taken for saved', async () => {
    const w = slow([true, false])
    w.edit(w.f, 'A')
    const old = w.close()
    await tick()
    w.f.value = 'other agent'
    w.open()
    w.edit(w.f, 'other change')
    await w.done(true)
    await old
    expect(w.closed()).toBe(0)
    await w.close()
    expect([w.asked, w.sent, w.closed()]).toEqual([['3: SOUL.md', '3: SOUL.md'], ['A'], 0])
  })

  it.each([['the question', true], ['a button', false]])('nor does the old closing, which waits for the save of %s, ask or save for the new window', async (_what, asked) => {
    const [md, soul] = [field('md', 'a'), field('soul', 'a')]
    const w = setup([md, soul], [asked])
    const sent: string[] = []
    let done = (_ok: boolean) => {}
    const first = w.add({ label: () => 'CLAUDE.md', fields: '#md', save: () => { sent.push('md'); return new Promise((r) => { done = r }) } })
    w.add({ label: () => 'SOUL.md', fields: '#soul', save: async () => { sent.push('soul'); return true } })
    w.open()
    w.edit(md, 'b')
    w.edit(soul, 'b')
    if (!asked) void first.save()
    const old = w.close()
    await tick()
    w.open()
    w.edit(soul, 'of the new window')
    done(true)
    await old
    expect([w.asked.length, sent, w.closed()]).toEqual([asked ? 1 : 0, ['md'], 0])
  })

  it('nor does a window with a question of its own, answered after it was opened again', async () => {
    const w = setup([])
    let yes = (_ok: boolean) => {}
    w.ask(() => new Promise((r) => { yes = r }))
    const old = w.close()
    w.open()
    yes(true)
    await old
    expect(w.closed()).toBe(0)
  })

  it('a save of the new window does not wait for the one of the old window', async () => {
    const w = slow([])
    w.edit(w.f, 'A')
    w.save()
    w.f.value = 'other agent'
    w.open()
    w.edit(w.f, 'B')
    w.save()
    expect(w.sent).toEqual(['A', 'B'])
  })

  describe('a server that does not answer', () => {
    afterEach(() => { vi.useRealTimers() })
    it('does not hold the window: after a while it is asked, and Discard closes', async () => {
      vi.useFakeTimers()
      const w = slow([true, 'alt'])
      w.edit(w.f, 'A')
      w.save()
      w.edit(w.f, 'X')
      let closing = w.close()
      await vi.advanceTimersByTimeAsync(14_000)
      expect(w.asked).toEqual([])
      await vi.advanceTimersByTimeAsync(2_000)
      expect(w.asked, 'not known to be saved').toEqual(['3: SOUL.md'])
      await vi.advanceTimersByTimeAsync(16_000)
      await closing
      expect([w.sent, w.closed()], 'Save waited for the same one').toEqual([['A'], 0])
      closing = w.close()
      await vi.advanceTimersByTimeAsync(16_000)
      await closing
      expect([w.asked.length, w.closed()]).toEqual([2, 1])
    })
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
    currentAgent: { name: 'a' }, card: { id: 'c' }, newForm: { style: { display: '' } }, kanbanAllLabels: [], unattachedLabelId: null, selectedColor: '#fff',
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
      const closing = w.close()
      await tick()
      expect([w.asked.length, w.closed()], 'while the request runs').toEqual([0, 0])
      await r.answer(500)
      await closing
      expect([w.asked.length, w.closed()], 'after a refusal').toEqual([1, 0])
      w.buttons[btn].go('click')
      await r.answer(200)
      await w.close()
      expect([w.asked.length, w.closed(), r.sent.length]).toEqual([1, 1, 2])
    })

  it.each([
    ['the team', 'saveTeamBtn', '\n})\n', {}],
    ['a custom model', 'saveModelBtn', '\n}, { restarts', {}],
  ])('%s: a refusal is not a save, a success is', async (_what, btn, end) => {
    const el = { value: 'custom:x', textContent: '', disabled: false, hidden: false, checked: false }
    const r = real(`wireSectionSave(agentDetailOverlay, '${btn}'`, end, field('editAgentModelCustomModelId', 'm'), {
      currentAgent: { name: 'a', running: true }, loadAgents() {}, startModelRestartPolling() {}, renderNewerModelRow() {},
      document: { getElementById: () => el, querySelectorAll: () => [] },
    })
    for (const [status, saved] of [[500, undefined], [200, true]] as const) {
      const saving = r.save()
      await r.answer(status)
      if (saved && btn === 'saveModelBtn') await r.answer(200) // the restart
      expect(await saving, String(status)).toBe(saved)
    }
  })

  it('a label that was created but not put on the card is not saved; the second try puts the same one on', async () => {
    const f = field('cardLabelNewName', 'A')
    const form = { style: { display: '' } }
    const sent: string[] = []
    const toasts: string[] = []
    let attach = 500
    const save = real("fields: '#cardLabelNewName'", '\n  } })', f, {
      newForm: form, kanbanAllLabels: [], showToast: (m: string) => { toasts.push(m) },
      fetch: async (url: string, o: { body: string }) => {
        sent.push(`${url} ${o.body}`)
        const status = url === '/api/kanban/labels' ? 200 : attach
        return { ok: status < 400, status, json: async () => ({ id: `n${sent.length}`, name: 'A' }) }
      },
    }).save
    const w = setup([f], [true, true])
    w.add({ label: () => 'Labels', fields: '#cardLabelNewName', draft: true, save })
    w.open()
    await w.close()
    expect([w.closed(), f.value, form.style.display, toasts]).toEqual([0, 'A', '', ['kanban.toast.label_add_error']])
    attach = 200
    await w.close()
    expect([w.closed(), f.value]).toEqual([1, ''])
    const on = '/api/kanban/c/labels {"labelId":"n1"}'
    expect(sent).toEqual(['/api/kanban/labels {"name":"A","color":"#fff"}', on, on])
    // A name that is not the one waiting for its card is a new label.
    f.value = 'A'
    await save()
    expect(sent[3]).toMatch(/^\/api\/kanban\/labels /)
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

/** The card window as the page has it: the real showCardDetail on fake elements, with a server that answers when told to. */
function cardWindow() {
  class El {
    [key: string]: unknown
    style: Record<string, string> = {}
    value = ''
    innerHTML = ''
    textContent = ''
    offsetParent = {}
    childNodes: unknown[] = []
    on = false
    classList = { add: () => { this.on = true }, remove: () => { this.on = false }, contains: () => this.on, toggle() {} }
    appendChild() {}
    append() {}
    replaceChildren() {}
    addEventListener() {}
    setAttribute() {}
    focus() {}
    closest() { return null }
    querySelector() { return new El() }
    querySelectorAll(): unknown[] { return [] }
  }
  const els: Record<string, El> = {}
  const el = (id: string) => (els[id] ??= new El())
  const overlay = el('cardDetailOverlay')
  overlay.querySelectorAll = ((sel: string) => (sel.startsWith('#') ? [el(sel.slice(1))] : [])) as never
  const waiting: Array<{ what: string; answer: (body?: unknown) => Promise<void> }> = []
  const names: Record<string, unknown> = {
    cardDetailOverlay: overlay, kanbanCards: [], kanbanAssignees: [{ name: 'anna', type: 'owner' }], kanbanAllLabels: [], unattachedLabelId: null,
    window: {}, t: (k: string) => k, _lang: 'hu', confirmDialog: async () => true, SAVE_ANSWER_MS: 15_000,
    populateAssigneeSelect: (id: string) => { el(id).value = 'anna' },
    document: { body: { style: {} }, getElementById: el, createElement: () => new El(), querySelectorAll: () => [] },
    fetch: (url: string, o?: { method?: string; body?: string }) => new Promise((r) => {
      waiting.push({
        what: `${o?.method ?? 'GET'} ${url.replace('/api/kanban', '') || `under ${JSON.parse(o?.body ?? '{}').parent_id}`}`,
        answer: async (body: unknown = []) => { r({ ok: true, status: 200, json: async () => body }); await tick() },
      })
    }),
  }
  const scope = new Proxy(names, { has: (o, k) => typeof k === 'string' && (k in o || !(k in globalThis)), get: (o, k) => (k === Symbol.unscopables ? undefined : k in o ? o[k as string] : () => '') })
  const src = `${SRC}\n${fn('closeModal')}\n${fn('renderCardLabelsSection')}\n${fn('showCardDetail')}`
  const api = new Function('scope', `with (scope) { ${src}\nreturn { showCardDetail, requestOverlayClose, confirmUnsavedInputClose } }`)(scope)
  overlay._closeCheck = () => api.confirmUnsavedInputClose(overlay)
  /** Answers the first request that is still waiting and matches. */
  const answer = async (what: string, body?: unknown) => {
    const i = waiting.findIndex((x) => x.what === what)
    expect(i, `${what} in ${waiting.map((x) => x.what).join(', ')}`).toBeGreaterThan(-1)
    await waiting.splice(i, 1)[0].answer(body)
  }
  const settle = async () => { for (let n = 0; n < 20; n++) { const i = waiting.findIndex((x) => x.what.startsWith('GET')); if (i < 0) return; await waiting.splice(i, 1)[0].answer() } }
  const card = (id: string) => ({ id, title: id, status: 'planned', priority: 'normal' })
  return {
    el, overlay, answer, settle, pending: () => waiting.map((x) => x.what).filter((x) => x.startsWith('POST')),
    show: (id: string) => { void api.showCardDetail(card(id)) },
    open: async (id: string) => { void api.showCardDetail(card(id)); await tick(); await settle() },
    press: (id: string) => { void (el(id).onclick as () => unknown)() },
    close: () => api.requestOverlayClose(overlay) as Promise<void>,
    hide: () => { overlay.on = false },
  }
}

describe('a late answer in the card window', () => {
  it('of a comment sent on card 1 does not bring card 1 back over card 2', async () => {
    const w = cardWindow()
    await w.open('1')
    w.el('commentContent').value = 'for one'
    w.press('addCommentBtn')
    w.hide()
    await w.open('2')
    w.el('commentContent').value = 'for two'
    await w.answer('POST /1/comments', { ok: true })
    await w.settle()
    expect([w.el('cardDetailTitle').textContent, w.el('commentContent').value, w.overlay.on]).toEqual(['2', 'for two', true])
    w.press('addCommentBtn')
    expect(w.pending()).toEqual(['POST /2/comments'])
  })

  it('of a label created on card 1 leaves the label form to card 2', async () => {
    const w = cardWindow()
    await w.open('1')
    w.el('cardLabelNewName').value = 'one'
    w.press('cardLabelNewSaveBtn')
    await w.answer('POST /labels', { id: 'n', name: 'one' })
    w.hide()
    await w.open('2')
    await w.answer('POST /1/labels')
    await w.settle()
    w.el('cardLabelNewName').value = 'two'
    w.press('cardLabelNewSaveBtn')
    await w.answer('POST /labels', { id: 'm', name: 'two' })
    expect(w.pending()).toEqual(['POST /2/labels'])
  })

  it('of the comments of card 1, when card 2 was opened first, does not tie the buttons to card 1', async () => {
    const w = cardWindow()
    w.show('1')
    await tick()
    w.show('2')
    await tick()
    await w.answer('GET /2/comments')
    await w.answer('GET /2/children')
    await w.answer('GET /1/comments')
    await w.settle()
    expect(w.el('cardDetailTitle').textContent).toBe('2')
    w.el('commentContent').value = 'x'
    w.press('addCommentBtn')
    w.el('newSubtaskTitle').value = 'y'
    w.press('addSubtaskBtn')
    expect(w.pending()).toEqual(['POST /2/comments', 'POST under 2'])
  })

  it('of the subtasks of card 1 does not either', async () => {
    const w = cardWindow()
    w.show('1')
    await tick()
    await w.answer('GET /1/comments')
    w.show('2')
    await tick()
    await w.answer('GET /2/comments')
    await w.answer('GET /2/children')
    await w.answer('GET /1/children')
    w.el('newSubtaskTitle').value = 'y'
    w.press('addSubtaskBtn')
    expect(w.pending()).toEqual(['POST under 2'])
  })

  it('of a comment does not stop the same card from being opened again', async () => {
    const w = cardWindow()
    await w.open('1')
    w.el('commentContent').value = 'a'
    w.press('addCommentBtn')
    w.hide()
    w.show('1')
    await tick()
    await w.answer('POST /1/comments', { ok: true })
    await w.settle()
    expect(w.overlay.on).toBe(true)
  })

  it('refreshes the same card, keeps the half-written subtask, and does not open a closed window', async () => {
    const w = cardWindow()
    await w.open('1')
    w.el('newSubtaskTitle').value = 'half'
    w.el('commentContent').value = 'a'
    w.press('addCommentBtn')
    await w.answer('POST /1/comments', { ok: true })
    await w.answer('GET /1/comments')
    await w.settle()
    expect([w.el('commentContent').value, w.el('newSubtaskTitle').value, w.overlay.on]).toEqual(['', 'half', true])
    w.el('commentContent').value = 'b'
    w.press('addCommentBtn')
    w.hide()
    await w.answer('POST /1/comments', { ok: true })
    await w.settle()
    expect(w.overlay.on).toBe(false)
    await w.open('1')
    expect([w.el('newSubtaskTitle').value, w.overlay.on], 'opened anew, the subtask starts empty').toEqual(['', true])
  })

  it('a subtask that is being sent during that refresh is not sent a second time at closing', async () => {
    const w = cardWindow()
    await w.open('1')
    w.el('newSubtaskTitle').value = 'sub'
    w.press('addSubtaskBtn')
    w.el('commentContent').value = 'a'
    w.press('addCommentBtn')
    await w.answer('POST /1/comments', { ok: true })
    await w.settle()
    const closing = w.close()
    await tick()
    expect(w.pending()).toEqual(['POST under 1'])
    await w.answer('POST under 1', { id: 's' })
    await closing
    expect([w.pending(), w.overlay.on]).toEqual([[], false])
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
    // That refresh keeps what is being written.
    expect(fn('showCardDetail')).toContain('renderCardLabelsSection(card, refresh)')
    expect(fn('renderCardLabelsSection')).toContain("if (!keepForm) newForm.style.display = 'none'")
  })

  it('the question is in both languages', () => {
    expect(LANG.hu['common.confirm.unsaved_sections']).toBe('Nincs elmentve: {list}. Elmented bezárás előtt?')
    expect(LANG.en['common.confirm.unsaved_sections']).toBe('Not saved: {list}. Save before closing?')
    expect(LANG.hu['common.confirm.unsaved_restarts']).toBe('{name} (az ügynök újraindul)')
    expect(LANG.en['common.confirm.unsaved_restarts']).toBe('{name} (restarts the agent)')
  })
})
