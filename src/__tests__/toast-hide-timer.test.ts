// TOASTTIMER1224: every toast started a timer of its own and left the one before running, so the first toast's timer
// also hid the second one: a long refusal could be gone before it was read. Now a new toast stops the earlier timer.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const slice = (from: string) => {
  const i = APP.indexOf(from)
  const j = i < 0 ? -1 : APP.indexOf('\n}\n', i)
  return i < 0 || j < 0 ? '' : APP.slice(i, j + 2)
}
const SRC = slice('function showToast(') + slice('function toastDuration(')

function page() {
  const classes = new Set<string>()
  const toast = {
    textContent: '',
    classList: {
      add: (c: string) => { classes.add(c) },
      remove: (c: string) => { classes.delete(c) },
      toggle: (c: string, on: boolean) => { if (on) classes.add(c); else classes.delete(c) },
    },
  }
  const showToast = new Function('toast', `${SRC}\nreturn showToast`)(toast) as (msg: string, duration?: unknown) => void
  return { showToast, visible: () => classes.has('visible') }
}

describe('a toast stays for its own time', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('one toast hides after its duration, as before', () => {
    const { showToast, visible } = page()
    showToast('saved')
    vi.advanceTimersByTime(2999)
    expect(visible()).toBe(true)
    vi.advanceTimersByTime(1)
    expect(visible()).toBe(false)
  })

  it('a long toast right after a short one is not hidden by the short one', () => {
    const { showToast, visible } = page()
    showToast('saved')
    vi.advanceTimersByTime(1000)
    showToast('x'.repeat(200), 'error') // 12 s
    vi.advanceTimersByTime(11999)
    expect(visible()).toBe(true)
    vi.advanceTimersByTime(1)
    expect(visible()).toBe(false)
  })

  it('a short toast after a long one hides at its own time, and nothing is left running', () => {
    const { showToast, visible } = page()
    showToast('first', 8000)
    vi.advanceTimersByTime(1000)
    showToast('second')
    vi.advanceTimersByTime(3000)
    expect(visible()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a toast after the one before was hidden shows for its full time', () => {
    const { showToast, visible } = page()
    showToast('first')
    vi.advanceTimersByTime(3000)
    showToast('second')
    vi.advanceTimersByTime(2999)
    expect(visible()).toBe(true)
  })
})
