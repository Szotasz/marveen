// Closing a form with unsaved text offers to save it: Cancel, Discard and Save, where it used to offer only to
// close without saving. In the kanban card, the schedule and the memory modal, which have one save each; the other
// modals keep the old question.
//
// The save closes its own modal when the server took it. When it did not (refused, no connection, a required field
// empty) the modal stays, with the text. The Save button and the question start the same save, never two at once.
// The shipped functions run here, cut out of web/app.js.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const LANG = (() => {
  const window: { _i18n?: Record<string, Record<string, string>> } = {}
  new Function('window', ['hu', 'en'].map((l) => readFileSync(new URL(`../../web/lang/${l}.js`, import.meta.url), 'utf-8')).join('\n'))(window)
  return window._i18n!
})()

function fn(name: string): string {
  const m = new RegExp(`\\n(?:async )?function ${name}\\(`).exec(APP)
  return m ? APP.slice(m.index + 1, APP.indexOf('\n}\n', m.index) + 2) : ''
}
const GUARD = ['overlayHasUnsavedInput', 'unsavedInputFields', 'confirmUnsavedInputClose', 'requestOverlayClose', 'attachOverlayCloseGuard', 'wireOverlaySave'].map(fn).join('\n')

type Answer = boolean | 'alt'
interface Question { title: string; message: string; okLabel: string; danger?: boolean; alt?: { label: string; danger?: boolean } }

function setup(answer: Answer | (() => Promise<Answer>), save?: (close: () => void) => Promise<void>) {
  let active = true
  let click = () => {}
  const overlay = { querySelectorAll: () => [{ offsetParent: {}, value: 'half a card' }], addEventListener: () => {}, classList: { contains: () => active } }
  const button = { addEventListener: (_e: string, f: () => void) => { click = f } }
  const asked: Question[] = []
  let closed = 0
  const close = () => { active = false; closed++ }
  const api = new Function('confirmDialog', 'closeModal', 't', `${GUARD}\nreturn { attachOverlayCloseGuard, requestOverlayClose, wireOverlaySave }`)(
    async (q: Question) => { asked.push(q); return typeof answer === 'function' ? answer() : answer }, close, (k: string) => k)
  let saves = 0
  api.attachOverlayCloseGuard(overlay)
  if (save) api.wireOverlaySave(overlay, button, () => { saves++; return save(close) })
  return { asked, close, clickSave: () => click(), request: () => api.requestOverlayClose(overlay) as Promise<void>, saves: () => saves, closed: () => closed }
}
const accepted = async (close: () => void) => { close() }
const refused = async () => {}

describe('closing a form with unsaved text', () => {
  it('asks with three answers: Cancel, Discard (red) and Save', async () => {
    const s = setup(false, accepted)
    await s.request()
    expect(s.asked).toEqual([{
      title: 'common.confirm.unsaved_title', message: 'common.confirm.unsaved_save', okLabel: 'common.save',
      alt: { label: 'common.confirm.unsaved_discard', danger: true },
    }])
  })

  it('Cancel keeps the form and saves nothing', async () => {
    const s = setup(false, accepted)
    await s.request()
    expect([s.saves(), s.closed()]).toEqual([0, 0])
  })

  it('Discard closes and saves nothing', async () => {
    const s = setup('alt', accepted)
    await s.request()
    expect([s.saves(), s.closed()]).toEqual([0, 1])
  })

  it('Save saves, and the save closes the form, once', async () => {
    const s = setup(true, accepted)
    await s.request()
    expect([s.saves(), s.closed()]).toEqual([1, 1])
  })

  it('a save that did not go through leaves the form open', async () => {
    const s = setup(true, refused)
    await s.request()
    expect([s.saves(), s.closed()]).toEqual([1, 0])
  })

  it('Save in the question while the button\'s own save still runs does not start a second one', async () => {
    let finish = () => {}
    const s = setup(true, async (close) => { await new Promise<void>((r) => { finish = r }); close() })
    s.clickSave()
    const done = s.request()
    await new Promise((r) => setTimeout(r, 0))
    finish()
    await done
    expect([s.saves(), s.closed()]).toEqual([1, 1])
  })

  it('Save after that save already closed the form does not save it again', async () => {
    let reply = (_a: Answer) => {}
    const s = setup(() => new Promise((r) => { reply = r }), accepted)
    const done = s.request()
    s.clickSave()
    await new Promise((r) => setTimeout(r, 0))
    reply(true)
    await done
    expect([s.saves(), s.closed()]).toEqual([1, 1])
  })

  it('after a refused save the button saves again', async () => {
    const s = setup(true, refused)
    await s.request()
    s.clickSave()
    expect(s.saves()).toBe(2)
  })

  it('a modal without a save of its own keeps the old question', async () => {
    const s = setup(true)
    await s.request()
    expect(s.asked).toEqual([{ title: 'common.confirm.unsaved_title', message: 'common.confirm.unsaved', okLabel: 'common.confirm.unsaved_ok', danger: true }])
    expect(s.closed()).toBe(1)
  })
})

describe('the three forms', () => {
  it.each([
    ['cardModalOverlay', "document.getElementById('saveCardBtn')", 'saveCardFromModal'],
    ['scheduleModalOverlay', 'saveScheduleBtn', 'saveScheduleFromModal'],
    ['memModalOverlay', "document.getElementById('saveMemBtn')", 'saveMemoryFromModal'],
  ])('%s: its button and the question start the same save, which closes it only after the server took it', (overlay, button, save) => {
    expect(APP.includes(`\nwireOverlaySave(${overlay}, ${button}, ${save})\n`)).toBe(true)
    expect(APP.includes(`${button}.addEventListener('click'`)).toBe(false)
    const body = fn(save)
    expect(body.match(new RegExp(`closeModal\\(${overlay}\\)`, 'g'))).toHaveLength(1)
    expect(body.indexOf(`closeModal(${overlay})`)).toBeGreaterThan(body.lastIndexOf('await fetch('))
  })
})

// The card's save had no test of its own that runs it: what the server answers decides whether the form closes.
describe('saving a card', () => {
  async function run(title: string, res: { ok: boolean; status?: number; json: () => Promise<unknown> } | Error) {
    const fields: Record<string, { value: string; focus: () => void }> = {}
    const focused: string[] = []
    const log: string[] = []
    const field = (id: string) => (fields[id] ??= { value: id === 'cardTitle' ? title : '', focus: () => { focused.push(id) } })
    const save = new Function('document', 'cardEditBaseVersion', 'fetch', 'showToast', 't', 'closeModal', 'cardModalOverlay', 'loadKanban', `${fn('saveCardFromModal')}\nreturn saveCardFromModal`)(
      { getElementById: field }, null,
      async () => { log.push('fetch'); if (res instanceof Error) throw res; return res },
      (m: string) => { log.push(m) }, (k: string) => k, () => { log.push('closed') }, {}, () => {})
    await save()
    return { log, focused }
  }
  it('an empty title sends nothing and puts the cursor there', async () => {
    expect(await run('  ', { ok: true, json: async () => ({}) })).toEqual({ log: [], focused: ['cardTitle'] })
  })
  it('accepted: closes', async () => {
    expect((await run('A', { ok: true, json: async () => ({}) })).log).toEqual(['fetch', 'kanban.toast.card_created', 'closed'])
  })
  it('refused, or no connection: stays open', async () => {
    expect((await run('A', { ok: false, status: 400, json: async () => ({ error: 'x' }) })).log).toEqual(['fetch', 'kanban.toast.save_error_msg'])
    expect((await run('A', new Error('net'))).log).toEqual(['fetch', 'kanban.toast.save_error_msg'])
  })
})

describe('the texts', () => {
  it.each([
    ['common.confirm.unsaved_save', 'A módosításaid nincsenek elmentve. Elmented őket bezárás előtt?', 'Your changes are not saved. Save them before closing?'],
    ['common.confirm.unsaved_discard', 'Elvetés', 'Discard'],
    ['settings.unsaved_warning', 'A módosított beállítások nincsenek elmentve. Elmented őket, mielőtt továbblépsz?', 'The changed settings are not saved. Save them before you leave?'],
  ])('%s', (key, hu, en) => {
    expect([LANG.hu[key], LANG.en[key]]).toEqual([hu, en])
  })
  it('the old Settings button text is gone from both', () => {
    expect([LANG.hu['settings.leave_ok'], LANG.en['settings.leave_ok']]).toEqual([undefined, undefined])
  })
})

// A number typed as "05" is saved as 5. It used to stay marked as unsaved after that, so Save on leaving Settings
// would have asked again for ever.
describe('saveAllSettings', () => {
  async function run(value: string, res: { ok: boolean; body?: object }) {
    const input = { value, dataset: { originalValue: '3' } as Record<string, string>, closest: () => null }
    const settingsDirty = new Map([['N', { input, type: 'int', originalValue: '3', errorEl: { textContent: '' } }]])
    const save = new Function('settingsDirty', 'document', 't', 'fetch', 'updateSettingsSaveBar', 'loadClaudePlansReadiness', 'showToast',
      `${fn('settingInputValue')}\n${fn('saveAllSettings')}\nreturn saveAllSettings`)(
      settingsDirty, { getElementById: () => null }, (k: string) => k,
      async () => ({ ok: res.ok, json: async () => res.body ?? {} }), () => {}, () => {}, () => {})
    await save()
    return settingsDirty.size
  }
  it.each([['5'], ['05']])('%s, accepted: nothing is unsaved any more', async (v) => { expect(await run(v, { ok: true })).toBe(0) })
  it.each([['5'], ['05']])('%s, refused: still unsaved', async (v) => { expect(await run(v, { ok: false })).toBe(1) })
})
