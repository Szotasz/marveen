// GROMZOADDLIMITUX1216 (Samu 101861 (a)): the agents panel's rate_limited sentence names no number. mxd 0.2.8 (#144)
// dropped its "3 list changes an hour" rule; what can still answer rate_limited on the agent paths is the controller
// (10 add requests an hour per install, its per-minute buckets) or mxd's avatar brake. An older mxd (0.2.7 and earlier)
// still counts 3 an hour. One sentence has to be true for both, so it carries no count.
// The REAL agentErr from web/app.js runs here with a t() over the real hu/en dictionaries.
import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '../..')
const APP = readFileSync(join(ROOT, 'web/app.js'), 'utf8')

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

/** The real function, with t() over one dictionary (unknown key -> the key, like the app's t). */
function real(name: string, dict: Record<string, string>): (code: string) => string {
  const t = (key: string, params?: Record<string, string>) => {
    let s = dict[key] ?? key
    if (params) for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, v)
    return s
  }
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function('t', `${fnSource(name)}; return ${name}`)(t) as (code: string) => string
}

beforeAll(async () => {
  ;(globalThis as unknown as { window: Record<string, unknown> }).window ||= {} as Record<string, unknown>
  await import(/* @vite-ignore */ '../../web/lang/hu.js' as string)
  await import(/* @vite-ignore */ '../../web/lang/en.js' as string)
  const i18n = (globalThis as unknown as { window: { _i18n: Record<string, Record<string, string>> } }).window._i18n
  hu = i18n.hu!
  en = i18n.en!
})

const KEY = 'gromzo.agents.err.rate_limited'

describe('the agents panel rate_limited sentence holds for an old and a new mxd', () => {
  it('is there in both languages, and the panel shows it for rate_limited', () => {
    for (const dict of [hu, en]) {
      expect(typeof dict[KEY]).toBe('string')
      expect(dict[KEY]!.length).toBeGreaterThan(10)
      expect(real('agentErr', dict)('rate_limited')).toBe(dict[KEY])
    }
  })

  it('names no number (no count an mxd version or the controller may not keep)', () => {
    for (const dict of [hu, en]) expect(dict[KEY]).not.toMatch(/\d/)
  })

  it('is no longer the "3 changes this hour" sentence', () => {
    expect(hu[KEY]).not.toContain('3 változtatás')
    expect(en[KEY]).not.toContain('3 changes')
  })

  it('uses no em or en dash', () => {
    for (const dict of [hu, en]) expect(dict[KEY]).not.toMatch(/[\u2013\u2014]/)
  })
})

describe('the line under the agents panel title', () => {
  const LINE = 'gromzo.agents.limit'

  it('names no number in either language', () => {
    for (const dict of [hu, en]) {
      expect(dict[LINE]!.length).toBeGreaterThan(10)
      expect(dict[LINE]).not.toMatch(/\d/)
    }
  })

  it('is the same sentence in index.html, shown until the dictionary loads', () => {
    const page = readFileSync(join(ROOT, 'web/index.html'), 'utf8')
    expect(page).toContain(`data-i18n="${LINE}">${hu[LINE]}</p>`)
  })
})

describe('a held main agent renamed since (HELDMAINOK1231)', () => {
  it('has a sentence of its own in both languages, and it names the button as the panel does', () => {
    for (const dict of [hu, en]) {
      const s = real('agentErr', dict)('held_renamed')
      expect(s).toBe(dict['gromzo.agents.err.held_renamed'])
      expect(s).toContain(dict['gromzo.agents.btn.reapprove'])
    }
  })
})
