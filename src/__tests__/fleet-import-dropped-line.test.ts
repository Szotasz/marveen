// IMPORTDROPPED1217: the fleet import's dry run and apply answer with the number of kanban comments and card events
// left out because their card is neither on this machine nor written by the import (wouldDrop / dropped). The panel
// turns that into one line in the owner's language. The REAL fleetDroppedLine from web/app.js runs here, with a t()
// that substitutes like the app's own over the real hu/en dictionaries.
import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '../..')
const APP = readFileSync(join(ROOT, 'web/app.js'), 'utf8')

type Drop = { kanbanComments?: unknown; kanbanCardEvents?: unknown } | null | undefined
let hu: Record<string, string>
let en: Record<string, string>

/** A named function's full source from app.js (balanced braces from its `function name(` line). */
function fnSource(name: string): string {
  const start = APP.indexOf(`function ${name}(`)
  if (start < 0) throw new Error(`no ${name} in app.js`)
  let depth = 0
  for (let i = APP.indexOf('{', start); i < APP.length; i++) {
    if (APP[i] === '{') depth++
    else if (APP[i] === '}' && --depth === 0) return APP.slice(start, i + 1)
  }
  throw new Error(`unbalanced ${name}`)
}

/** The real fleetDroppedLine, with t() over one dictionary, substituting like window.t in app.js. */
function droppedLine(dict: Record<string, string>): (drop: Drop, key: string) => string | null {
  const t = (key: string, params: Record<string, unknown> = {}) =>
    (dict[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => (params[k] != null ? String(params[k]) : `{${k}}`))
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function('t', `${fnSource('fleetDroppedLine')}; return fleetDroppedLine`)(t) as (drop: Drop, key: string) => string | null
}

beforeAll(async () => {
  ;(globalThis as unknown as { window: Record<string, unknown> }).window ||= {} as Record<string, unknown>
  await import(/* @vite-ignore */ '../../web/lang/hu.js' as string)
  await import(/* @vite-ignore */ '../../web/lang/en.js' as string)
  const i18n = (globalThis as unknown as { window: { _i18n: Record<string, Record<string, string>> } }).window._i18n
  hu = i18n.hu!
  en = i18n.en!
})

const KEYS = ['fleet.import.would_drop', 'fleet.import.dropped'] as const

describe('the fleet import names the comments and events it leaves out (IMPORTDROPPED1217)', () => {
  it('both keys are there in both languages, with both counts and no dash', () => {
    for (const dict of [hu, en]) {
      for (const key of KEYS) {
        const s = dict[key]
        expect(typeof s, `${key}`).toBe('string')
        expect(s).toContain('{comments}')
        expect(s).toContain('{events}')
        expect(s).not.toMatch(/[\u2013\u2014]/)
      }
    }
  })

  it('the line carries both numbers, in each language, for the dry run and the apply', () => {
    for (const dict of [hu, en]) {
      const line = droppedLine(dict)
      for (const key of KEYS) {
        const s = line({ kanbanComments: 3, kanbanCardEvents: 7 }, key)
        expect(s).not.toBeNull()
        expect(s).toContain('3')
        expect(s).toContain('7')
        expect(s).not.toMatch(/\{\w+\}/)
        // one side alone is still shown, with a 0 for the other
        expect(line({ kanbanComments: 0, kanbanCardEvents: 2 }, key)).toContain('2')
        expect(line({ kanbanComments: 1, kanbanCardEvents: 0 }, key)).toContain('1')
      }
    }
  })

  it('nothing is shown when nothing is left out, or when an older server sends no count', () => {
    const line = droppedLine(en)
    for (const drop of [{ kanbanComments: 0, kanbanCardEvents: 0 }, undefined, null, {}, { kanbanComments: 'x' }]) {
      expect(line(drop as Drop, 'fleet.import.would_drop')).toBeNull()
    }
  })

  it('the dry run puts the line with its warnings, and the apply result shows it', () => {
    // the wiring in the two click handlers: the dry run reads wouldDrop, the apply reads dropped
    expect(APP).toContain("fleetDroppedLine(data.wouldDrop, 'fleet.import.would_drop')")
    expect(APP).toContain("fleetDroppedLine(data.dropped, 'fleet.import.dropped')")
    expect(APP).toContain('<div class="fleet-dry-run-warnings">⚠️ ${warningLines.map(w => escapeHtml(w)).join(\'<br>\')}</div>')
    expect(APP).toContain('${droppedLine ? `<div class="fleet-dry-run-warnings">⚠️ ${escapeHtml(droppedLine)}</div>` : \'\'}')
  })
})
