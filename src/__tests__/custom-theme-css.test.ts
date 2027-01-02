// CSS contract for the optional custom theme (GH #2868).
// --on-accent is the colour of text drawn on an --accent background. It is
// white in both shipped themes (so they render exactly as before), and a custom
// theme with a light accent can set it dark. A rule that paints --accent and
// then hard-codes white text would defeat that, so none may exist.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const CSS = readFileSync(new URL('../../web/style.css', import.meta.url), 'utf-8')
const HTML = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf-8')

function rootBlock(): string {
  const i = CSS.indexOf(':root {')
  return CSS.slice(i, CSS.indexOf('}', i))
}

describe('--on-accent', () => {
  it('is defined as white in :root, and the dark theme does not change it', () => {
    expect(rootBlock()).toMatch(/--on-accent:\s*#fff;/)
    const d = CSS.indexOf('[data-theme="dark"] {')
    expect(CSS.slice(d, CSS.indexOf('}', d))).not.toMatch(/--on-accent/)
  })

  it('no rule paints --accent and hard-codes white text', () => {
    const bad: string[] = []
    for (const m of CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const body = m[2]
      if (/background(?:-color)?:\s*var\(--accent(?:-hover)?\)/.test(body) && /(?<![-\w])color:\s*(?:white|#fff\b|#ffffff)/i.test(body)) {
        bad.push(m[1].trim().split('\n').pop()!)
      }
    }
    expect(bad).toEqual([])
  })
})

describe('toggle icon for the third state', () => {
  it('index.html carries a hidden-by-default custom icon in the theme toggle', () => {
    const btn = HTML.slice(HTML.indexOf('id="themeToggle"'), HTML.indexOf('</button>', HTML.indexOf('id="themeToggle"')))
    expect(btn).toContain('class="icon-custom"')
    expect(CSS).toMatch(/\.theme-toggle \.icon-custom \{ display: none; \}/)
    expect(CSS).toMatch(/\[data-theme="custom"\] \.icon-sun, \[data-theme="custom"\] \.icon-moon \{ display: none; \}/)
  })
})
