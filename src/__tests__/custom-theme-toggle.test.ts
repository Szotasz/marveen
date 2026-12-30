// The theme toggle in web/app.js (GH #2868): a third state, 'custom', exists
// only when the server linked store/custom-theme.css (<link id="customThemeCss">).
// Without the link the toggle must behave exactly as before: light <-> dark,
// saved in localStorage 'cc-theme'. Runs the real "=== Theme ===" block of
// app.js in a vm against a minimal document stub.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const start = APP.indexOf('// === Theme ===')
const end = APP.indexOf('// === Language toggle ===')
const BLOCK = APP.slice(start, end)

interface Env { attrs: Record<string, string>; store: Record<string, string>; click: () => void }

function boot(opts: { link: boolean; saved?: string; prefersDark?: boolean; themeBase?: string }): Env {
  const attrs: Record<string, string> = { 'data-theme': 'light' }
  const store: Record<string, string> = opts.saved ? { 'cc-theme': opts.saved } : {}
  let onClick: () => void = () => {}
  const html = {
    getAttribute: (k: string) => (k in attrs ? attrs[k] : null),
    setAttribute: (k: string, v: string) => { attrs[k] = String(v) },
    removeAttribute: (k: string) => { delete attrs[k] },
  }
  const document = {
    documentElement: html,
    getElementById: (id: string) => {
      if (id === 'themeToggle') return { addEventListener: (_: string, fn: () => void) => { onClick = fn } }
      if (id === 'customThemeCss') return opts.link ? {} : null
      return null
    },
  }
  const ctx = {
    document,
    localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v } },
    window: { matchMedia: () => ({ matches: !!opts.prefersDark }) },
    // Only the custom state reads the computed --theme-base.
    getComputedStyle: () => ({
      getPropertyValue: (p: string) => (p === '--theme-base' && attrs['data-theme'] === 'custom' ? ` ${opts.themeBase ?? ''}` : ''),
    }),
  }
  runInNewContext(BLOCK, ctx)
  return { attrs, store, click: () => onClick() }
}

describe('theme block found', () => {
  it('app.js still has the Theme block before the Language toggle', () => {
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
  })
})

describe('no custom theme file (no link): unchanged two-state toggle', () => {
  it('cycles light -> dark -> light and saves each step', () => {
    const e = boot({ link: false })
    expect(e.attrs['data-theme']).toBe('light')
    e.click(); expect(e.attrs['data-theme']).toBe('dark'); expect(e.store['cc-theme']).toBe('dark')
    e.click(); expect(e.attrs['data-theme']).toBe('light'); expect(e.store['cc-theme']).toBe('light')
    expect(e.attrs['data-theme-base']).toBeUndefined()
  })

  it('restores a saved light/dark choice and follows the system preference when none is saved', () => {
    expect(boot({ link: false, saved: 'dark' }).attrs['data-theme']).toBe('dark')
    expect(boot({ link: false, saved: 'light', prefersDark: true }).attrs['data-theme']).toBe('light')
    expect(boot({ link: false, prefersDark: true }).attrs['data-theme']).toBe('dark')
  })

  it('a saved "custom" whose file is gone falls back to the system preference and keeps the saved choice', () => {
    const light = boot({ link: false, saved: 'custom' })
    expect(light.attrs['data-theme']).toBe('light')
    const dark = boot({ link: false, saved: 'custom', prefersDark: true })
    expect(dark.attrs['data-theme']).toBe('dark')
    expect(dark.store['cc-theme']).toBe('custom')
    // From the fallback the toggle is the plain two-state one again.
    dark.click(); expect(dark.attrs['data-theme']).toBe('light')
  })
})

describe('custom theme file present (link)', () => {
  it('cycles light -> dark -> custom -> light and saves each step', () => {
    const e = boot({ link: true, themeBase: 'dark' })
    e.click(); expect(e.attrs['data-theme']).toBe('dark')
    e.click(); expect(e.attrs['data-theme']).toBe('custom'); expect(e.store['cc-theme']).toBe('custom')
    expect(e.attrs['data-theme-base']).toBe('dark')
    e.click(); expect(e.attrs['data-theme']).toBe('light')
    expect(e.attrs['data-theme-base']).toBeUndefined()
  })

  it('restores a saved custom choice with the base the file declares', () => {
    expect(boot({ link: true, saved: 'custom', themeBase: 'dark' }).attrs['data-theme-base']).toBe('dark')
    expect(boot({ link: true, saved: 'custom', themeBase: 'light' }).attrs['data-theme-base']).toBe('light')
  })

  it('a theme that declares no --theme-base (or an unknown one) counts as light', () => {
    expect(boot({ link: true, saved: 'custom' }).attrs['data-theme-base']).toBe('light')
    expect(boot({ link: true, saved: 'custom', themeBase: 'neon' }).attrs['data-theme-base']).toBe('light')
  })
})
