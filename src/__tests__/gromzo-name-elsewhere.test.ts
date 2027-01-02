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
    'async function heldRowNow(row) {', 'function nameRefused(row, code, tried) {', 'function heldNameText(row, code) {', 'async function switchOn(row) {', 'async function pollOnce() {'].map(cut),
].join('\n')

interface Row { slug: string, name: string, main?: boolean, held?: boolean, heldRename?: boolean, gromzo?: boolean, gromzoName?: string }

/** The panel with one row; the list read again gives `reloaded` (null: it cannot be read), and every request is refused
 *  with the next of `codes`. */
function panel(row: Row, dict: Record<string, string>, codes: string[], reloaded: Row | null = row) {
  const local = new Map<string, { kind: string, text?: string }>()
  const nameDraft = new Map<string, string>()
  const posts: unknown[] = []
  const page = new Function('t', 'local', 'nameDraft', 'nameAsk', 'post', 'render', 'confirmDialog', 'document', 'stopPolling', 'first', 'again',
    `let rows = first\nasync function loadAgents() { rows = again }\n${PAGE}\nreturn { switchOn, pollOnce, nameFieldShown, nameFor, now: () => rows[0] }`)(
    (key: string) => dict[key] ?? key, local, nameDraft, new Set(),
    async (_slug: string, action: string, body: unknown) => { posts.push([action, body]); return { ok: false, status: 409, json: async () => ({ error: codes.shift() }) } },
    () => {}, async () => true, { hidden: false }, () => {}, [row], reloaded ? [reloaded] : [],
  ) as { switchOn: (row: Row) => Promise<void>, pollOnce: () => Promise<void>, nameFieldShown: (row: Row, pending: boolean) => boolean, nameFor: (row: Row) => string, now: () => Row | undefined }
  const shown = () => page.now() ?? row
  return {
    local, nameDraft, posts,
    approveAgain: () => page.switchOn(shown()),
    poll: () => page.pollOnce(),
    seen: () => ({ ...local.get(row.slug), field: page.nameFieldShown(shown(), false) }),
    prefill: () => page.nameFor(shown()),
  }
}

/** The row's error and whether it has a name field, after its switch-on was answered with `code`. */
async function refused(row: Row, code: string, dict: Record<string, string>) {
  const p = panel(row, dict, [code])
  await p.approveAgain()
  return p.seen()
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

    it(`${lang}: a held row has no name field and keeps today's sentence`, async () => {
      expect(await refused({ ...SUB, held: true }, 'name_taken_elsewhere', dict)).toEqual({ kind: 'error', text: dict[key('name_taken_held')], field: false })
    })

    // The main agent never gets the new code from the server (gromzo-agents.test.ts), only name_taken.
    it(`${lang}: any other taken name, and the main agent's, keeps today's sentence`, async () => {
      for (const row of [SUB, { slug: 'main', name: 'Marveen', main: true }]) {
        for (const code of ['name_taken', 'reserved_name']) expect(await refused(row, code, dict)).toEqual({ kind: 'error', text: dict[key('reserved_name')], field: true })
      }
    })
  }
})

describe('another name for a held agent', () => {
  const SUB = { slug: 'zara', name: 'Zara', gromzoName: 'Zara 2', held: true }
  const MAIN = { slug: 'main', name: 'Marveen', gromzoName: 'Marveen 2', main: true, held: true, gromzo: true }
  const key = (k: string) => `gromzo.agents.err.${k}`

  for (const lang of ['hu', 'en'] as const) {
    const dict = dictionary(lang)

    it(`${lang}: a taken name offers the field, with the name mxd lists, and the next request carries what is in it`, async () => {
      for (const row of [SUB, MAIN]) for (const code of ['name_taken', 'reserved_name']) {
        const p = panel({ ...row, heldRename: true }, dict, [code, 'pending_exists'])
        expect(p.seen().field, 'not before the refusal').toBe(false)
        await p.approveAgain()
        expect(p.seen()).toEqual({ kind: 'error', text: dict[key('name_taken_held_field')], field: true })
        expect(p.prefill()).toBe(row.gromzoName)
        p.nameDraft.set(row.slug, ' Más Név ')
        await p.approveAgain()
        expect(p.posts).toEqual([['enable', null], ['enable', { name: 'Más Név' }]])
        expect(p.seen()).toEqual({ kind: 'error', text: dict[key('pending_exists_held')], field: true })
      }
    })

    it(`${lang}: no field and no name sent unless mxd says exactly true`, async () => {
      for (const heldRename of [undefined, false, 1, 'true'] as Array<boolean | undefined>) {
        for (const [row, text] of [[SUB, 'name_taken_held'], [MAIN, 'name_taken_held_main']] as const) {
          const p = panel({ ...row, heldRename }, dict, ['name_taken', 'pending_exists'])
          await p.approveAgain()
          expect(p.seen(), String(heldRename)).toEqual({ kind: 'error', text: dict[key(text)], field: false })
          await p.approveAgain()
          expect(p.posts).toEqual([['enable', null], ['enable', null]])
          expect(p.seen().text).toBe(dict[key('pending_exists')])
        }
      }
    })

    it(`${lang}: a row that is not held keeps today's sentences, with a typed name too`, async () => {
      const p = panel({ slug: 'zara', name: 'Zara' }, dict, ['bad_display_name', 'pending_exists'])
      await p.approveAgain()
      expect(p.seen()).toEqual({ kind: 'error', text: dict[key('bad_display_name')], field: true })
      await p.approveAgain()
      expect(p.posts).toEqual([['enable', null], ['enable', { name: 'Zara' }]])
      expect(p.seen()).toEqual({ kind: 'error', text: dict[key('pending_exists')], field: true })
    })

    it(`${lang}: what mxd says when the name is refused counts, not what the page read earlier`, async () => {
      for (const [before, after] of [[false, true], [true, false]] as const) {
        const p = panel({ ...SUB, heldRename: before }, dict, ['name_taken'], { ...SUB, heldRename: after })
        await p.approveAgain()
        expect(p.seen()).toEqual({ kind: 'error', text: dict[key(after ? 'name_taken_held_field' : 'name_taken_held')], field: after })
      }
      // The list cannot be read: the row as it was.
      const p = panel({ ...SUB, heldRename: true }, dict, ['name_taken'], null)
      await p.approveAgain()
      expect(p.seen()).toEqual({ kind: 'error', text: dict[key('name_taken_held_field')], field: true })
    })

    it(`${lang}: a name refused at the approval offers the field too, with the name the owner typed`, async () => {
      const p = panel({ ...MAIN, heldRename: false }, dict, ['name_taken'], { ...MAIN, heldRename: true })
      p.nameDraft.set(MAIN.slug, 'Marveen 3')
      p.local.set(MAIN.slug, { kind: 'pending' })
      await p.poll()
      expect(p.posts.map((x) => (x as unknown[])[0])).toEqual(['consent'])
      expect(p.seen()).toEqual({ kind: 'error', text: dict[key('name_taken_held_field')], field: true })
      expect(p.prefill()).toBe('Marveen 3')
    })

    // The server says held_changed (gromzo-agents.test.ts): the row read again meanwhile is not held any more.
    it(`${lang}: an agent that runs again by the time of the approval is not told to switch off and on`, async () => {
      const p = panel({ ...SUB, held: false }, dict, ['held_changed'])
      p.local.set(SUB.slug, { kind: 'pending' })
      await p.poll()
      expect(p.seen()).toMatchObject({ kind: 'error', text: dict[key('held_changed')] })
    })

    it(`${lang}: every name code on a held row has the sentence that fits it, with the field and without`, async () => {
      for (const [code, withField, sub, main] of [
        ['name_taken', 'name_taken_held_field', 'name_taken_held', 'name_taken_held_main'],
        ['name_taken_elsewhere', 'name_taken_held_field', 'name_taken_held', 'name_taken_held_main'],
        ['reserved_name', 'name_taken_held_field', 'name_taken_held', 'name_taken_held_main'],
        ['bad_name', 'bad_name_held_field', 'bad_name', 'bad_name'],
        ['bad_display_name', 'bad_name_held_field', 'bad_display_name', 'bad_display_name'],
        ['mixed_script', 'mixed_script_held_field', 'mixed_script', 'mixed_script'],
      ] as const) {
        for (const [row, without] of [[SUB, sub], [MAIN, main]] as const) {
          expect(await refused({ ...row, heldRename: true }, code, dict), code).toEqual({ kind: 'error', text: dict[key(withField)], field: true })
          expect(await refused({ ...row, heldRename: false }, code, dict), code).toEqual({ kind: 'error', text: dict[key(without)], field: false })
        }
      }
    })

    it(`${lang}: the held row's sentences are there, differ, and name the button as the panel does`, async () => {
      const own = ['held_changed', 'pending_exists_held', 'name_taken_held_field', 'bad_name_held_field', 'mixed_script_held_field']
      for (const k of own) expect(dict[key(k)], k).toContain(dict['gromzo.agents.btn.reapprove'])
      expect(dict[key('name_taken_held_main')]).toContain('name_taken')
      const all = [...own, 'name_taken_held_main', 'name_taken_held', 'pending_exists', 'reserved_name', 'bad_name', 'mixed_script'].map((k) => dict[key(k)])
      expect(new Set(all).size).toBe(all.length)
      expect((await refused({ ...MAIN, heldRename: true }, 'held_changed', dict)).text).toBe(dict[key('held_changed')])
    })
  }
})
