// GTWOMACHNAME1231: a switch-on whose name an agent of another machine holds. The page's own functions of web/app.js run
// here, with the real dictionaries: which sentence the row gets, and whether it offers the name field.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..', '..')
const APP = readFileSync(join(ROOT, 'web', 'app.js'), 'utf-8')

// A function of web/app.js by its first line, to its closing brace.
function cut(head: string): string {
  const start = APP.indexOf(head)
  if (start < 0 || APP.indexOf(head, start + 1) >= 0) throw new Error(`not once in web/app.js: ${head}`)
  let depth = 0
  for (let i = APP.indexOf('{', start); i < APP.length; i++) {
    if (APP[i] === '{') depth++
    else if (APP[i] === '}' && --depth === 0) return APP.slice(start, i + 1)
  }
  throw new Error(`unbalanced: ${head}`)
}

function dictionary(lang: 'hu' | 'en'): Record<string, string> {
  const window = { _i18n: {} as Record<string, Record<string, string>> }
  vm.runInNewContext(readFileSync(join(ROOT, 'web', 'lang', `${lang}.js`), 'utf-8'), { window })
  return window._i18n[lang]!
}

const PAGE = [
  /^ {2}const NAME_CODES = .*$/m.exec(APP)![0],
  ...['function agentErr(code) {', 'async function codeOf(r) {', 'function nameFieldShown(row, pending) {', 'function nameFor(row) {',
    'function nameRefused(row, code, tried) {', 'async function switchOn(row) {'].map(cut),
].join('\n')

interface Row { slug: string, name: string, main?: boolean, held?: boolean }

/** The row's error and whether it has a name field, after its switch-on was answered with `code`. */
async function refused(row: Row, code: string, dict: Record<string, string>) {
  const local = new Map<string, { kind: string, text?: string }>()
  const page = new Function('t', 'local', 'nameDraft', 'nameAsk', 'post', 'render', 'loadAgents', 'confirmDialog', `${PAGE}\nreturn { switchOn, nameFieldShown }`)(
    (key: string) => dict[key] ?? key, local, new Map(), new Set(),
    async () => ({ ok: false, status: 409, json: async () => ({ error: code }) }), () => {}, async () => {}, async () => true,
  ) as { switchOn: (row: Row) => Promise<void>, nameFieldShown: (row: Row, pending: boolean) => boolean }
  await page.switchOn(row)
  return { ...local.get(row.slug), field: page.nameFieldShown(row, false) }
}

describe('a name held by an agent of another machine', () => {
  const SUB = { slug: 'zara', name: 'Zara' }
  const key = (k: string) => `gromzo.agents.err.${k}`

  for (const lang of ['hu', 'en'] as const) {
    const dict = dictionary(lang)

    it(`${lang}: a sub-agent's row says it and offers the name field`, async () => {
      const text = dict[key('name_taken_elsewhere')]!
      expect(text).toContain('gromzo.com/account')
      expect(text).toContain(lang === 'hu' ? '„A Marveenjeid”' : '“Your Marveens”')
      expect(await refused(SUB, 'name_taken_elsewhere', dict)).toEqual({ kind: 'error', text, field: true })
    })

    it(`${lang}: the main agent and a held row keep today's sentences`, async () => {
      const general = dict[key('reserved_name')]!
      const held = dict[key('name_taken_held')]!
      expect(await refused({ slug: 'main', name: 'Marveen', main: true }, 'name_taken_elsewhere', dict)).toMatchObject({ kind: 'error', text: general })
      expect(await refused({ slug: 'main', name: 'Marveen', main: true, held: true }, 'name_taken_elsewhere', dict)).toMatchObject({ kind: 'error', text: general })
      expect(await refused({ ...SUB, held: true }, 'name_taken_elsewhere', dict)).toEqual({ kind: 'error', text: held, field: false })
    })

    it(`${lang}: any other taken name keeps today's sentence`, async () => {
      for (const code of ['name_taken', 'reserved_name']) expect(await refused(SUB, code, dict)).toEqual({ kind: 'error', text: dict[key('reserved_name')], field: true })
    })
  }
})
