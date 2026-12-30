// HOSTINGERDOCSEN1208 (Samu 92078): the operator page and the video review page are bilingual with the colleague
// page's pattern: the dashboard's language files, marveen.lang read only, data-i18n* in the HTML, t() in the script.
// These tests pin that every key the pages use exists in both languages, that the HTML keeps its Hungarian text as
// the hu.js value (the page reads the same before the script runs), and that no Hungarian literal is left in the
// scripts. lang-parity.test.ts already pins the hu/en key-set and placeholder parity.
import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const WEB = join(__dirname, '..', '..', 'web')
const read = (f: string) => readFileSync(join(WEB, f), 'utf8')

let hu: Record<string, string>
let en: Record<string, string>

beforeAll(async () => {
  ;(globalThis as unknown as { window: Record<string, unknown> }).window ||= {} as Record<string, unknown>
  await import(/* @vite-ignore */ '../../web/lang/hu.js' as string)
  await import(/* @vite-ignore */ '../../web/lang/en.js' as string)
  const i18n = (globalThis as unknown as { window: { _i18n: Record<string, Record<string, string>> } }).window._i18n
  hu = i18n.hu
  en = i18n.en
})

const decode = (s: string) => s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
const stripComments = (js: string) => js.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1')

for (const page of ['operator', 'video-review'] as const) {
  describe(`${page} page i18n`, () => {
    const html = read(`${page}.html`)
    const js = read(`${page}.js`)

    it('loads the two language files before its own script', () => {
      const h = html.indexOf('<script src="/lang/hu.js"></script>')
      const e = html.indexOf('<script src="/lang/en.js"></script>')
      const own = html.indexOf(`<script src="/${page}.js"></script>`)
      expect(h).toBeGreaterThan(-1)
      expect(e).toBeGreaterThan(h)
      expect(own).toBeGreaterThan(e)
    })

    it('every data-i18n* key in the HTML exists in hu.js and en.js', () => {
      const keys = [...html.matchAll(/data-i18n(?:-placeholder|-aria|-title)?="([^"]+)"/g)].map((m) => m[1])
      expect(keys.length).toBeGreaterThan(0)
      for (const k of keys) {
        expect(hu[k], `hu ${k}`).toBeTruthy()
        expect(en[k], `en ${k}`).toBeTruthy()
      }
    })

    it('an element\'s Hungarian text in the HTML is its hu.js value, byte for byte', () => {
      const pairs = [...html.matchAll(/<(\w+)[^>]*\sdata-i18n="([^"]+)"[^>]*>([^<]*)<\/\1>/g)]
      expect(pairs.length).toBeGreaterThan(0)
      for (const [, , key, text] of pairs) {
        if (text.trim() === '') continue
        expect(decode(text.trim()), key).toBe(hu[key])
      }
      for (const m of html.matchAll(/\splaceholder="([^"]*)"[^>]*data-i18n-placeholder="([^"]+)"|data-i18n-placeholder="([^"]+)"[^>]*\splaceholder="([^"]*)"/g)) {
        const text = m[1] ?? m[4]
        const key = m[2] ?? m[3]
        expect(decode(text), key).toBe(hu[key])
      }
    })

    it('every t() key in the script exists in hu.js and en.js', () => {
      const keys = [...js.matchAll(/\bt\(\s*'([a-z0-9_.-]+)'/g)].map((m) => m[1])
      expect(keys.length).toBeGreaterThan(0)
      for (const k of keys) {
        expect(hu[k], `hu ${k}`).toBeTruthy()
        expect(en[k], `en ${k}`).toBeTruthy()
      }
    })

    it('reads marveen.lang and never writes it', () => {
      expect(js).toMatch(/localStorage\.getItem\('marveen\.lang'\)/)
      expect(js).not.toMatch(/setItem\(\s*'marveen\.lang'/)
    })

    it('no Hungarian string literal is left in the script (outside comments)', () => {
      const code = stripComments(js)
      const lits = [...code.matchAll(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g)].map((m) => m[0])
      expect(lits.filter((s) => /[áéíóöőúüűÁÉÍÓÖŐÚÜŰ]/.test(s))).toEqual([])
    })
  })
}
