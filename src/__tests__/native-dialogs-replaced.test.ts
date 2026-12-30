// The last native browser dialogs of the dashboard, now in the app's own one: the fleet's red button and
// its lift, leaving Settings with unsaved values, disconnecting the agent catalog, and deleting a note.
//
// The red button is the reason: it asked in two native dialogs, and in the second one Cancel (and Escape)
// froze the fleet, because confirm() has only two answers. Now one dialog has a button for each, and
// Cancel, the close button, Escape and the backdrop all leave the fleet alone.
//
// The shipped functions run here, cut out of web/app.js, against a small fake DOM.
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { REASON_MAX } from '../web/fleet-freeze.js'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const LANG = Object.fromEntries((['hu', 'en'] as const).map((code) => {
  const ctx: { window: { _i18n?: Record<string, Record<string, string>> } } = { window: {} }
  vm.runInNewContext(readFileSync(new URL(`../../web/lang/${code}.js`, import.meta.url), 'utf-8'), ctx)
  return [code, ctx.window._i18n![code]]
})) as Record<'hu' | 'en', Record<string, string>>

// A top-level function declaration, up to its closing brace at column 0.
function fn(name: string): string {
  const m = new RegExp(`\\n(?:async )?function ${name}\\(`).exec(APP)
  return m ? APP.slice(m.index + 1, APP.indexOf('\n}\n', m.index) + 2) : ''
}

interface El {
  tag: string; className: string; textContent: string; value: string; type: string; disabled: boolean
  attrs: Record<string, string>; children: El[]; removed: boolean; offsetParent: object
  listeners: Record<string, ((e: unknown) => unknown)[]>
  setAttribute(k: string, v: string): void
  append(...c: El[]): void
  appendChild(c: El): El
  addEventListener(ev: string, f: (e: unknown) => unknown): void
  querySelectorAll(): El[]
  contains(o: unknown): boolean
  remove(): void
  focus(): void
}

function makeDom() {
  const overlays: El[] = []
  const keys: ((e: unknown) => void)[] = []
  let focused: El | null = null
  const all = (e: El): El[] => [e, ...e.children.flatMap(all)]
  const el = (tag: string): El => {
    const e: El = {
      tag, className: '', textContent: '', value: '', type: '', disabled: false, attrs: {}, children: [], removed: false, offsetParent: {}, listeners: {},
      setAttribute: (k, v) => { e.attrs[k] = v },
      append: (...c) => { e.children.push(...c) },
      appendChild: (c) => { e.children.push(c); return c },
      addEventListener: (ev, f) => { (e.listeners[ev] ??= []).push(f) },
      querySelectorAll: () => all(e).slice(1).filter((x) => x.tag === 'button' || x.tag === 'input'),
      contains: (o) => all(e).includes(o as El),
      remove: () => { e.removed = true },
      focus: () => { focused = e },
    }
    return e
  }
  const byId: Record<string, El> = {}
  const document = {
    createElement: el,
    getElementById: (id: string) => (byId[id] ??= el('div')),
    activeElement: null,
    addEventListener: (_ev: string, f: (e: unknown) => void) => { keys.push(f) },
    removeEventListener: (_ev: string, f: (e: unknown) => void) => { keys.splice(keys.indexOf(f), 1) },
    body: { appendChild: (c: El) => { overlays.push(c); return c } },
  }
  const open = () => overlays.filter((o) => !o.removed)
  const top = () => { const o = open().at(-1); if (!o) throw new Error('no dialog is open'); return o }
  const button = (text: string) => {
    const b = all(top()).find((x) => x.tag === 'button' && x.textContent === text)
    if (!b) throw new Error(`no button "${text}"`)
    return b
  }
  return {
    document, byId, open, top, button,
    focused: () => focused,
    input: () => all(top()).find((x) => x.tag === 'input')!,
    texts: () => all(top()).map((x) => x.textContent).filter(Boolean),
    // As in a browser, a disabled button gets no click.
    click: (b: El) => { if (!b.disabled) for (const f of b.listeners.click ?? []) f({ target: b }) },
    type(text: string) { const i = this.input(); i.value = text; for (const f of i.listeners.input ?? []) f({ target: i }) },
    escape: () => { for (const f of [...keys]) f({ key: 'Escape' }) },
    backdrop: () => { const o = top(); for (const f of o.listeners.click ?? []) f({ target: o }) },
  }
}
type Dom = ReturnType<typeof makeDom>
const settle = () => new Promise((r) => setTimeout(r, 0))
const hu = (k: string) => LANG.hu[k] ?? k

const CLOSERS: [string, (d: Dom) => void][] = [
  ['Cancel', (d) => d.click(d.button(hu('common.cancel')))],
  ['the close button', (d) => d.click(d.button('×'))],
  ['Escape', (d) => d.escape()],
  ['the backdrop', (d) => d.backdrop()],
]

describe('confirmDialog with a second answer and a reason field', () => {
  function ask(opts: (d: Dom) => object) {
    const dom = makeDom()
    const confirmDialog = new Function('document', 't', `${fn('confirmDialog')}\nreturn confirmDialog`)(dom.document, hu) as (o: object) => Promise<unknown>
    return { dom, answer: confirmDialog({ title: 'T', message: 'M', okLabel: 'Ok', ...opts(dom) }) }
  }

  it('the second button stands between Cancel and the confirm button and resolves \'alt\'', async () => {
    const { dom, answer } = ask(() => ({ alt: { label: 'Other', danger: true } }))
    const row = dom.top().querySelectorAll().filter((x) => x.tag === 'button').map((x) => x.textContent)
    expect(row).toEqual(['×', hu('common.cancel'), 'Other', 'Ok'])
    expect(dom.button('Other').className).toBe('btn-danger')
    dom.click(dom.button('Other'))
    await expect(answer).resolves.toBe('alt')
  })

  it.each([[true, true], [false, false]])('a required field (%s) holds both answers back while it is empty or blank', (required, held) => {
    const { dom } = ask((d) => {
      const input = d.document.createElement('input')
      return { alt: { label: 'Other' }, content: input, focusField: input, required }
    })
    const disabled = () => [dom.button('Other').disabled, dom.button('Ok').disabled]
    expect(dom.focused()).toBe(dom.input())
    expect(disabled()).toEqual([held, held])
    dom.type('   ')
    expect(disabled()).toEqual([held, held])
    dom.type('because')
    expect(disabled()).toEqual([false, false])
    dom.type('')
    expect(disabled()).toEqual([held, held])
    expect(dom.button(hu('common.cancel')).disabled).toBe(false)
  })
})

describe('the fleet\'s red button', () => {
  function setup() {
    const dom = makeDom()
    const calls: { url: string; body: unknown }[] = []
    const run = new Function('document', 't', 'fetch', 'showToast', 'renderFleetFreeze', 'pollFleetFreeze', 'setInterval', 'FLEET_FREEZE_POLL_MS',
      `${['confirmDialog', 'confirmDialogInput', 'askFleetFreeze', 'wireFleetFreeze'].map(fn).join('\n')}\nwireFleetFreeze()`)
    run(dom.document, hu,
      async (url: string, init?: { body?: string }) => { calls.push({ url, body: init?.body ? JSON.parse(init.body) : null }); return { ok: true, status: 200, json: async () => ({}) } },
      () => {}, () => {}, () => {}, () => {}, 1)
    return { dom, calls, pull: () => dom.click(dom.byId.fleetFreezeBtn), lift: () => dom.click(dom.byId.fleetUnfreezeBtn) }
  }

  it('asks once, says what each button does, and sends nothing before an answer', () => {
    const { dom, calls, pull } = setup()
    pull()
    expect(dom.open()).toHaveLength(1)
    for (const k of ['title', 'freeze_hint', 'stop_hint', 'freeze', 'stop']) expect(dom.texts()).toContain(hu(`fleet_freeze.dialog.${k}`))
    expect(dom.texts()).toContain(hu('fleet_freeze.prompt.reason'))
    expect((dom.input() as El & { maxLength?: number }).maxLength).toBe(REASON_MAX)
    expect(calls).toEqual([])
  })

  it.each(CLOSERS)('%s leaves the fleet alone, with a reason typed in too', async (_n, close) => {
    const { dom, calls, pull } = setup()
    pull()
    dom.type('strange mails')
    close(dom)
    await settle()
    expect(dom.open()).toEqual([])
    expect(calls).toEqual([])
  })

  it.each([['freeze', 'freeze'], ['stop', 'stop']])('the %s button sends its own mode with the trimmed reason', async (key, mode) => {
    const { dom, calls, pull } = setup()
    pull()
    dom.type('  strange mails ')
    dom.click(dom.button(hu(`fleet_freeze.dialog.${key}`)))
    await settle()
    expect(calls).toEqual([{ url: '/api/fleet/freeze', body: { reason: 'strange mails', mode } }])
  })

  it('without a reason neither button does anything', async () => {
    const { dom, calls, pull } = setup()
    pull()
    dom.click(dom.button(hu('fleet_freeze.dialog.freeze')))
    dom.click(dom.button(hu('fleet_freeze.dialog.stop')))
    await settle()
    expect(dom.open()).toHaveLength(1)
    expect(calls).toEqual([])
  })

  it.each(CLOSERS)('the lift: %s keeps the fleet frozen', async (_n, close) => {
    const { dom, calls, lift } = setup()
    lift()
    close(dom)
    await settle()
    expect(calls).toEqual([])
  })

  it('the lift: its own button lifts', async () => {
    const { dom, calls, lift } = setup()
    lift()
    expect(dom.texts()).toContain(hu('fleet_freeze.prompt.unfreeze'))
    dom.click(dom.button(hu('fleet_freeze.unfreeze')))
    await settle()
    expect(calls.map((c) => c.url)).toEqual(['/api/fleet/unfreeze'])
  })
})

describe('leaving Settings with unsaved values', () => {
  // `save`: what the page's own save does; one that goes through leaves nothing unsaved.
  function setup(dirty = true, save: (d: Map<string, object>) => unknown = (d) => d.clear()) {
    const dom = makeDom()
    let saves = 0
    const shown: string[] = []
    const urls: string[] = []
    const settingsDirty = new Map<string, object>(dirty ? [['KEY', {}]] : [])
    const settingsPage = dom.document.getElementById('settingsPage') as El & { hidden?: boolean; id?: string }
    settingsPage.hidden = false
    settingsPage.id = 'settingsPage'
    const location = { hash: '#settings' }
    const ctx: Record<string, unknown> = {
      document: { ...dom.document, querySelector: () => ({ classList: { toggle() {} } }) },
      t: hu, settingsDirty, location,
      history: { replaceState: (_s: unknown, _t: string, u: string) => { urls.push(u); location.hash = u } },
      updateSettingsSaveBar: () => {},
      saveAllSettings: async () => { saves++; await save(settingsDirty) },
      pages: [settingsPage], navLinks: [],
      openSidebarGroupForPage: (id: string) => { shown.push(id) }, stopAgentsBusyPoll: () => {}, stopKanbanRefresh: () => {},
      loadDocs: () => {}, loadVaultPage: () => {}, loadSettings: () => { shown.push('settings reloaded') },
    }
    vm.createContext(ctx)
    vm.runInContext(`let settingsLeaveTarget = null\n${['confirmDialog', 'askSettingsLeave', 'switchPage'].map(fn).join('\n')}`, ctx)
    const go = (id: string) => { location.hash = `#${id}`; (ctx.switchPage as (p: string) => void)(id) }
    return { dom, shown, urls, settingsDirty, location, go, saves: () => saves }
  }
  const LEAVE = hu('common.confirm.unsaved_discard')
  const SAVE = hu('common.save')

  it('nothing unsaved: the page changes at once, with no question', () => {
    const { dom, shown, go } = setup(false)
    go('docs')
    expect(dom.open()).toEqual([])
    expect(shown).toEqual(['docs'])
  })

  it('unsaved: the page stays while the question is open, and changes on Discard, unsaved', async () => {
    const { dom, shown, settingsDirty, go, saves } = setup()
    go('docs')
    expect(dom.texts()).toContain(hu('settings.unsaved_warning'))
    expect(shown).toEqual([])
    dom.click(dom.button(LEAVE))
    await settle()
    expect(shown).toEqual(['docs'])
    expect(settingsDirty.size).toBe(0) // left behind on purpose: closing the tab must not ask about them again
    expect(saves()).toBe(0)
  })

  it('Save saves them, then the page changes', async () => {
    const { dom, shown, go, saves } = setup()
    go('docs')
    expect(dom.button(LEAVE).className).toBe('btn-danger')
    expect(dom.button(SAVE).className).toBe('btn-primary')
    dom.click(dom.button(SAVE))
    await settle()
    expect(saves()).toBe(1)
    expect(shown).toEqual(['docs'])
  })

  it('a value the server refused keeps the user on Settings, with the value', async () => {
    const { dom, shown, settingsDirty, location, go } = setup(true, () => {})
    go('docs')
    dom.click(dom.button(SAVE))
    await settle()
    expect(shown).toEqual([])
    expect(settingsDirty.size).toBe(1)
    expect(location.hash).toBe('#settings')
    go('docs')
    expect(dom.open()).toHaveLength(1)
  })

  it('another page asked for while the save runs: no second question, the last page opens', async () => {
    let finish = () => {}
    const { dom, shown, go } = setup(true, async (d) => { await new Promise<void>((r) => { finish = r }); d.clear() })
    go('docs')
    dom.click(dom.button(SAVE))
    await settle()
    go('vault')
    expect(dom.open()).toEqual([])
    expect(shown).toEqual([])
    finish()
    await settle()
    expect(shown).toEqual(['vault'])
  })

  it.each(CLOSERS)('%s stays on Settings, keeps the values, and the address says Settings again', async (_n, close) => {
    const { dom, shown, settingsDirty, location, go, saves } = setup()
    go('docs')
    close(dom)
    await settle()
    expect(shown).toEqual([])
    expect(settingsDirty.size).toBe(1)
    expect(location.hash).toBe('#settings')
    expect(saves()).toBe(0)
  })

  it('another page asked for while the question is open (the Back button): still one question, the last page wins', async () => {
    const { dom, shown, go } = setup()
    go('docs')
    go('vault')
    expect(dom.open()).toHaveLength(1)
    dom.click(dom.button(LEAVE))
    await settle()
    expect(shown).toEqual(['vault'])
  })

  it('Back to Settings while the question is open does not reload the page over the unsaved values', async () => {
    const { dom, shown, settingsDirty, go } = setup()
    go('docs')
    go('settings')
    expect(shown).toEqual([])
    dom.click(dom.button(LEAVE))
    await settle()
    expect(shown).toEqual([])
    expect(settingsDirty.size).toBe(1)
  })

  it('a second try after a Cancel asks again', async () => {
    const { dom, go } = setup()
    go('docs')
    dom.click(dom.button(hu('common.cancel')))
    await settle()
    go('docs')
    expect(dom.open()).toHaveLength(1)
  })
})

describe('disconnecting the agent catalog', () => {
  function setup() {
    const dom = makeDom()
    const calls: string[] = []
    const disconnect = new Function('document', 't', 'fetch', 'readActionReply', 'showToast', 'agentPkgErrorText', 'loadAgentCatalogPage',
      `${fn('confirmDialog')}\n${fn('agentCatalogDisconnect')}\nreturn agentCatalogDisconnect`)(
      dom.document, hu, async (url: string, init: { method: string }) => { calls.push(`${init.method} ${url}`); return {} },
      async () => ({ ok: true }), () => {}, () => '', () => {}) as () => Promise<void>
    return { dom, calls, disconnect }
  }

  it.each(CLOSERS)('%s keeps the connection', async (_n, close) => {
    const { dom, calls, disconnect } = setup()
    const done = disconnect()
    close(dom)
    await done
    expect(calls).toEqual([])
  })

  it('the confirm button disconnects', async () => {
    const { dom, calls, disconnect } = setup()
    const done = disconnect()
    const ok = dom.top().querySelectorAll().at(-1)!
    expect([ok.className, ok.textContent]).toEqual(['btn-danger', hu('agentCatalog.disconnect')])
    dom.click(ok)
    await done
    expect(calls).toEqual(['DELETE /api/agent-packages/credential'])
  })
})

describe('deleting a note', () => {
  function setup() {
    const dom = makeDom()
    const calls: { url: string; body: unknown }[] = []
    new Function('document', 't', 'fetch', 'showToast', 'loadNotesPage', 'ensureMarveenLoaded', 'kanbanMoveActor',
      `let notesPageWired = false\n${['confirmDialog', 'confirmDialogInput', 'wireNotesPage'].map(fn).join('\n')}\nwireNotesPage()`)(
      dom.document, hu, async (url: string, init: { body: string }) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, json: async () => ({}) } },
      () => {}, () => {}, async () => {}, () => 'Owner')
    const btn = { dataset: { noteDone: 'n1' }, disabled: false }
    const done = () => { for (const f of dom.byId.notesTbody.listeners.click) void f({ target: { closest: () => btn } }) }
    return { dom, calls, done }
  }

  it.each(CLOSERS)('%s keeps the note', async (_n, close) => {
    const { dom, calls, done } = setup()
    done()
    dom.type('called already')
    close(dom)
    await settle()
    expect(calls).toEqual([])
  })

  it.each([['  called already ', 'called already'], ['', null]])('the reason is optional: "%s" is sent as %s', async (typed, sent) => {
    const { dom, calls, done } = setup()
    done()
    if (typed) dom.type(typed)
    dom.click(dom.button(hu('common.delete')))
    await settle()
    expect(calls).toEqual([{ url: '/api/notes/n1', body: { by: 'Owner', reason: sent } }])
  })
})

describe('the texts', () => {
  it('every new text exists in both languages, and the old "OK = stop, Cancel = freeze" question is gone', () => {
    for (const code of ['hu', 'en'] as const) {
      for (const k of ['fleet_freeze.dialog.title', 'fleet_freeze.dialog.freeze', 'fleet_freeze.dialog.stop', 'fleet_freeze.dialog.freeze_hint',
        'fleet_freeze.dialog.stop_hint', 'fleet_freeze.dialog.unfreeze_title', 'common.confirm.unsaved_discard', 'notes.delete.title']) expect(LANG[code][k], `${code} ${k}`).toBeTruthy()
      expect(LANG[code]['fleet_freeze.prompt.stop']).toBeUndefined()
    }
  })
})
