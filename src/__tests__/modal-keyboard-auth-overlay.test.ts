// A sign-in window can appear over an open modal when the session ends. Tab used to walk into the modal behind it, Escape
// closed that modal, and a modal that closed behind it pulled the focus back. The shipped handlers run here against a
// small fake document.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const fn = (name: string) => {
  const start = src.indexOf(`\nfunction ${name}(`) + 1
  return src.slice(start, src.indexOf('\n}\n', start) + 2)
}
const handlers = src.slice(src.indexOf('// Escape closes the modal on top.'), src.indexOf('// === Avatar Gallery ==='))

type El = { name: string; focus: () => void; offsetParent: object; isConnected: boolean }

function page(auth: string | null, confirm = false) {
  const doc = { activeElement: null as unknown }
  const el = (name: string): El => {
    const e: El = { name, offsetParent: {}, isConnected: true, focus: () => { doc.activeElement = e } }
    return e
  }
  const box = (names: string[]) => {
    const items = names.map(el)
    return {
      items, hidden: false, classList: { remove() {}, contains: () => true }, _returnFocus: null as El | null,
      contains: (x: unknown) => items.includes(x as El), querySelectorAll: () => items, querySelector: () => null,
    }
  }
  const modal = box(['modal-first', 'modal-last'])
  const authBox = box(['auth-first', 'auth-last'])
  const closed: unknown[] = []
  const capture: ((e: unknown) => unknown)[] = []
  const bubble: ((e: unknown) => unknown)[] = []
  const document = Object.assign(doc, {
    body: { style: {} },
    addEventListener: (_: string, h: (e: unknown) => unknown, useCapture = false) => { (useCapture ? capture : bubble).push(h) },
    querySelector: (s: string) => (s === '.confirm-dialog' ? (confirm ? {} : null) : modal),
    querySelectorAll: (s: string) => (s === '.modal-overlay.active' ? [modal] : auth && s.includes(`#${auth}`) ? [authBox] : []),
  })
  const closeModal = fn('closeModal')
  const api = new Function('document', 'getComputedStyle', 'requestOverlayClose', 'skillModalOverlay',
    `${fn('authOverlay')}\n${fn('topModal')}\n${closeModal}\n${handlers}\nreturn { closeModal }`,
  )(document, () => ({ zIndex: '200' }), async (o: unknown) => { closed.push(o) }, {}) as { closeModal: (o: unknown) => void }
  const press = (key: string, shiftKey = false) => {
    let stopped = false
    const e = { key, shiftKey, defaultPrevented: false, preventDefault() { e.defaultPrevented = true }, stopPropagation() { stopped = true } }
    for (const h of capture) h(e)
    if (!stopped) for (const h of bubble) h(e)
    return (doc.activeElement as El | null)?.name
  }
  return { modal, authBox, closed, press, closeModal: api.closeModal, active: () => (doc.activeElement as El | null)?.name, el }
}

describe.each(['mv-login-overlay', 'mv-reset-overlay', 'mv-setup-code-overlay', 'mv-token-overlay'])('%s over an open modal', (id) => {
  it('Tab and Shift+Tab stay in it', () => {
    const p = page(id)
    p.authBox.items[1]!.focus()
    expect(p.press('Tab')).toBe('auth-first')
    expect(p.press('Tab', true)).toBe('auth-last')
    p.modal.items[0]!.focus()
    expect(p.press('Tab')).toBe('auth-first')
  })
  it('Tab stays in it over a confirm dialog too', () => {
    const p = page(id, true)
    p.authBox.items[1]!.focus()
    expect(p.press('Tab')).toBe('auth-first')
  })
  it('Escape does not close the modal behind it', () => {
    const p = page(id)
    p.press('Escape')
    expect(p.closed).toEqual([])
  })
  it('a modal that closes behind it does not take the focus', () => {
    const p = page(id)
    p.authBox.items[0]!.focus()
    p.modal._returnFocus = p.el('opener')
    p.closeModal(p.modal)
    expect(p.active()).toBe('auth-first')
  })
})

describe('without a sign-in window', () => {
  it('the modal keeps its own keyboard handling', () => {
    const p = page(null)
    p.modal.items[1]!.focus()
    expect(p.press('Tab')).toBe('modal-first')
    p.press('Escape')
    expect(p.closed).toEqual([p.modal])
    p.modal._returnFocus = p.el('opener')
    p.closeModal(p.modal)
    expect(p.active()).toBe('opener')
  })
})
