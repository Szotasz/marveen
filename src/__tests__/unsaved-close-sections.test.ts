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
    await new Promise((r) => setTimeout(r, 0))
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
    await new Promise((r) => setTimeout(r, 0))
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
    await new Promise((r) => setTimeout(r, 0))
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
    const s = w.add({ label: () => 'Comments', fields: '#c', draft: true, save: () => { runs++; return new Promise((r) => { done = r }) } })
    void s.save()
    const closing = w.close()
    await new Promise((r) => setTimeout(r, 0))
    done(true)
    await closing
    expect([runs, w.closed()]).toEqual([1, 1])
  })

  it('a form is saved on submit, without the browser sending it', () => {
    const w = setup([field('f')])
    let runs = 0
    w.wire('nameForm', 'Name', '#f', async () => { runs++; return true })
    expect(w.buttons.nameForm.go('submit')).toBe(true)
    expect(runs).toBe(1)
  })
})

describe('the two windows', () => {
  const wired = [...APP.matchAll(/^wireSectionSave\(agentDetailOverlay, '(\w+)', \(\) => (.*?), '(.*?)', async \(\) => \{\n([\s\S]*?)\n\}(?:, \{.*\})?\)$/gm)]
    .map(([, id, label, fields, body]) => ({ id, label, fields, body }))
  const added = [...APP.matchAll(/addOverlaySection\((\w+), \{ label: \(\) => (.*?), fields: '(.*?)'(.*)$/gm)]
    .map(([, overlay, label, fields, rest]) => ({ overlay, label, fields, rest }))

  it('every "save this part" button of the agent window has its part, so a new one is not forgotten', () => {
    const buttons = [...HTML.matchAll(/class="[^"]*agent-save-section[^"]*" id="(\w+)"/g)].map((m) => m[1])
    expect(buttons.length).toBeGreaterThan(14)
    const known = wired.map((s) => s.id)
    // The access switch has its own listener. "Save and restart" of the main agent restarts it, so it stays a deliberate press.
    expect(buttons.filter((b) => !known.includes(b))).toEqual(['saveCodexSandboxBtn', 'mainAuthApplyBtn'])
    expect(added.filter((s) => s.overlay === 'agentDetailOverlay').map((s) => s.fields)).toEqual(['input[name="editAgentCodexSandbox"], #editAgentCodexWebSearch'])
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
    expect(fn('saveCodexSandbox')).toContain('return true')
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
    expect(APP).toContain("document.getElementById('addCommentBtn').onclick = async () => { if (await commentSection.save()) showCardDetail(card) }")
    expect(APP).toContain("document.getElementById('addSubtaskBtn').onclick = async () => { if (await subtaskSection.save()) showCardDetail(card) }")
  })

  it('the question is in both languages', () => {
    expect(LANG.hu['common.confirm.unsaved_sections']).toBe('Nincs elmentve: {list}. Elmented bezárás előtt?')
    expect(LANG.en['common.confirm.unsaved_sections']).toBe('Not saved: {list}. Save before closing?')
    expect(LANG.hu['common.confirm.unsaved_restarts']).toBe('{name} (az ügynök újraindul)')
    expect(LANG.en['common.confirm.unsaved_restarts']).toBe('{name} (restarts the agent)')
  })
})
