import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// The colleague page (docs/board-access.md, "Colleague login") makes links in a card's description and comments
// clickable, shows the first Drive or Docs link as a button on the card, and uses a label colour only when it is a
// hex colour. The helpers are pure; they are lifted out of web/colleague.js and run here.

const web = (f: string) => readFileSync(join(__dirname, '..', '..', 'web', f), 'utf-8')
const js = web('colleague.js')

function fnSource(name: string): string {
  const start = js.indexOf(`  function ${name}(`)
  expect(start, name).toBeGreaterThan(-1)
  const end = js.indexOf('\n  }\n', start)
  return js.slice(start, end + 4)
}

type Part = { text?: string; url?: string }
const helpers = new Function(
  [fnSource('linkParts'), fnSource('driveLink'), fnSource('labelColor'), 'return { linkParts, driveLink, labelColor }'].join('\n'),
)() as { linkParts: (t: unknown) => Part[]; driveLink: (t: unknown) => string | null; labelColor: (c: unknown) => string | null }

describe('colleague page: links', () => {
  it('splits a text into plain pieces and http(s) links, leaving closing punctuation as text', () => {
    expect(helpers.linkParts('See https://example.com/a?b=1, then (https://x.test/y).')).toEqual([
      { text: 'See ' }, { url: 'https://example.com/a?b=1' }, { text: ', then (' }, { url: 'https://x.test/y' }, { text: ').' },
    ])
    expect(helpers.linkParts('no link here')).toEqual([{ text: 'no link here' }])
    expect(helpers.linkParts('')).toEqual([])
    expect(helpers.linkParts(null)).toEqual([])
  })

  it('never makes a link of a non-http scheme', () => {
    const parts = helpers.linkParts('javascript:alert(1) data:text/html,x ftp://h/f')
    expect(parts.every((p) => p.url === undefined)).toBe(true)
  })

  it('the Drive button takes the first Drive or Docs link only', () => {
    const d = 'Spec: https://example.com/spec and folder https://drive.google.com/drive/folders/abc and https://docs.google.com/d/x'
    expect(helpers.driveLink(d)).toBe('https://drive.google.com/drive/folders/abc')
    expect(helpers.driveLink('https://docs.google.com/spreadsheets/d/1')).toBe('https://docs.google.com/spreadsheets/d/1')
    expect(helpers.driveLink('https://drive.google.com.evil.test/x https://example.com')).toBeNull()
    expect(helpers.driveLink(undefined)).toBeNull()
  })

  it('a label colour is used only as a hex colour', () => {
    expect(helpers.labelColor('#3b82f6')).toBe('#3b82f6')
    expect(helpers.labelColor(' #abc ')).toBe('#abc')
    for (const bad of ['red', 'url(x)', '#12345', '', null, 7]) expect(helpers.labelColor(bad)).toBeNull()
  })

  it('every server text reaches the page as a text node or a link, never as HTML', () => {
    expect(js).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML/)
  })
})
