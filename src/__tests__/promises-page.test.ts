// The open-promises list on the Notes page (web/app.js, the block between '// === Promise list ===' and
// '// === End promise list ==='). The browser code has no module boundary, so exactly that block and the real
// escapeHtml are sliced out of web/app.js and run in a vm against a minimal fake DOM, with the two real
// dictionaries for the texts. What is checked: only open rows, in the server's order; every stored value reaches
// the page as text; the list is read only and is fetched again on every visit, the newest answer being the only
// one that may paint; and the markup and both dictionaries say what they should.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const APP_JS = readFileSync(join(ROOT, 'web', 'app.js'), 'utf-8')
const INDEX_HTML = readFileSync(join(ROOT, 'web', 'index.html'), 'utf-8')

function slice(source: string, startMarker: string, endMarker: string): string {
  const a = source.indexOf(startMarker)
  if (a < 0) throw new Error(`marker not found: ${startMarker}`)
  const b = source.indexOf(endMarker, a)
  if (b < 0) throw new Error(`marker not found: ${endMarker}`)
  return source.slice(a, b)
}

const BLOCK_START = '// === Promise list ==='
const BLOCK_END = '// === End promise list ==='
// Exactly the delimited block, and exactly the real escapeHtml (slice() stops before its closing brace, which
// the appended text supplies again).
const BLOCK = slice(APP_JS, BLOCK_START, BLOCK_END)
const ESCAPE_HTML = slice(APP_JS, 'function escapeHtml(str)', '\n}\n') + '\n}\n'
// The real t(): the lookup, the English fallback and the interpolation, as the page uses them.
const T_RUNTIME = slice(APP_JS, 'window.t = function t(key, params = {}) {', '\n  }\n') + '\n  }\n'

/** The two dictionaries, loaded from their scripts into a fresh VM. */
function dictionaries(): Record<'hu' | 'en', Record<string, string>> {
  const ctx: { window: Record<string, unknown> } = { window: {} }
  vm.createContext(ctx)
  vm.runInContext(readFileSync(join(ROOT, 'web', 'lang', 'hu.js'), 'utf-8'), ctx)
  vm.runInContext(readFileSync(join(ROOT, 'web', 'lang', 'en.js'), 'utf-8'), ctx)
  return ctx.window._i18n as Record<'hu' | 'en', Record<string, string>>
}
const I18N = dictionaries()
const EN = I18N.en
const HU = I18N.hu

interface Row {
  id: string; agent: string; to_whom: string; what: string; due_at: number; card_id: string | null
  status: string; close_reason: string | null; created_at: number; updated_at: number
}
const row = (over: Partial<Row> = {}): Row => ({
  id: '0a1b2c3d', agent: 'scout', to_whom: 'ops-lead', what: 'send the report', due_at: 3000, card_id: null,
  status: 'open', close_reason: null, created_at: 10, updated_at: 10, ...over,
})

type FetchImpl = (url: string, init?: unknown) => Promise<unknown>
interface DateCall { ms: number; locale?: string; options?: unknown }

/**
 * A Date that records what it is asked -- the constructor's argument, and toLocaleString's locale and options
 * -- and answers with its own text, so a rendered deadline is the same in every timezone and on every machine.
 */
function recordingDate(calls: DateCall[], nowMs = 1_800_000_000_000) {
  return class RecordingDate {
    private ms: number
    constructor(ms: number) { this.ms = ms; calls.push({ ms }) }
    toLocaleString(locale: string, options: unknown) {
      Object.assign(calls[calls.length - 1], { locale, options })
      return `<due:${this.ms}>`
    }
    static now() { return nowMs }
  }
}

/** A fake <div> for escapeHtml: textContent -> innerHTML the way a browser does it (& < > only), so what is
 * measured is app.js's own escaping, not a stand-in that is stricter than the DOM. */
function fakeDocument() {
  const els: Record<string, { innerHTML: string } | null> = {}
  return {
    els,
    getElementById: (id: string) => els[id] ?? null,
    createElement: () => {
      let html = ''
      return {
        set textContent(v: unknown) { html = String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') },
        get innerHTML() { return html },
      }
    },
  }
}

interface Page {
  ctx: Record<string, unknown>
  tbody: { innerHTML: string }
  /** Every fetch the page made. */
  calls: Array<{ url: string; init?: unknown }>
  window: Record<string, unknown>
  dateCalls: DateCall[]
  setFetch: (impl: FetchImpl) => void
  render: (rows: unknown, now: number) => string
  formatDue: (unix: number) => string
  load: () => Promise<void>
}

function page(opts: { lang?: 'hu' | 'en'; fetch?: FetchImpl; i18n?: unknown; table?: boolean; nowMs?: number } = {}): Page {
  const document = fakeDocument()
  const tbody = { innerHTML: '' }
  if (opts.table !== false) document.els.openPromisesTbody = tbody
  const calls: Page['calls'] = []
  const dateCalls: DateCall[] = []
  let impl: FetchImpl = opts.fetch ?? (() => Promise.reject(new Error('this test sets no fetch')))
  const window: Record<string, unknown> = { _i18n: opts.i18n ?? I18N }
  if (opts.lang !== undefined) window._lang = opts.lang
  const ctx: Record<string, unknown> = {
    window,
    document,
    localStorage: { getItem: () => null }, // t() reads one dev flag, and nothing else
    Date: recordingDate(dateCalls, opts.nowMs),
    fetch: (url: string, init?: unknown) => { calls.push({ url, init }); return impl(url, init) },
  }
  vm.createContext(ctx)
  vm.runInContext(
    T_RUNTIME + '\n' +
    'const t = window.t\n' +
    ESCAPE_HTML + '\n' +
    BLOCK +
    '\nglobalThis.render = renderOpenPromises; globalThis.formatDue = formatPromiseDue; globalThis.load = loadOpenPromises',
    ctx,
  )
  return {
    ctx, tbody, calls, window, dateCalls,
    setFetch: fn => { impl = fn },
    render: (rows, now) => (ctx.render as (r: unknown, n: number) => string)(rows, now),
    formatDue: unix => (ctx.formatDue as (u: number) => string)(unix),
    load: () => (ctx.load as () => Promise<void>)(),
  }
}

const ok = (json: unknown) => ({ ok: true, status: 200, json: async () => json })
const messageRow = (text: string) => `<tr><td colspan="5" class="notes-empty">${text}</td></tr>`
/** The cells of every row as the page shows them: text only, entities decoded. */
function cells(html: string): string[][] {
  const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  return [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map(([, tr]) =>
    [...tr!.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(([, td]) => decode(td!.replace(/<[^>]+>/g, ''))))
}
/** Every tag of a rendered table, as it came out of the renderer. */
const tags = (html: string) => html.match(/<[^>]+>/g) ?? []
/** The ids a rendered table shows, row by row. */
const shownIds = (html: string) => [...html.matchAll(/#([0-9a-f]{8})</g)].map(m => m[1])
const OPTIONS = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }

describe('Notes page: the open-promises list', () => {
  it('promise_page_renders_open_sorted_rows', () => {
    const p = page({ lang: 'en' })
    // Shuffled, with tied deadlines: open and closed rows alike.
    const rows = [
      row({ id: 'c0000001', what: 'third: same deadline, filed last', due_at: 3000, created_at: 30 }),
      row({ id: 'bb000005', what: 'already kept', due_at: 2000, created_at: 5, status: 'done', close_reason: 'kept' }),
      row({ id: '0a000002', what: 'second: same deadline and filing time, greater id', due_at: 3000, created_at: 10 }),
      row({ id: 'aa000009', what: 'soonest deadline although filed last of all', due_at: 1000, created_at: 99 }),
      row({ id: 'bb000006', what: 'taken back', due_at: 1500, created_at: 6, status: 'withdrawn', close_reason: 'gone' }),
      row({ id: '0a000001', what: 'first of the tie: least id', due_at: 3000, created_at: 10 }),
      row({ id: 'dd000004', to_whom: 'release-captain', what: 'due this very second', due_at: 2500, created_at: 4, card_id: 'CARD-4' }),
    ]
    const asGiven = rows.map(r => r.id)
    const html = p.render(rows, 2500)
    const trs = html.split('<tr').slice(1)
    // open rows only, by due_at, then created_at, then id
    expect(shownIds(html)).toEqual(['aa000009', 'dd000004', '0a000001', '0a000002', 'c0000001'])
    expect(html).not.toContain('already kept')
    expect(html).not.toContain('taken back')
    expect(rows.map(r => r.id)).toEqual(asGiven) // the array it was given is not re-ordered
    // five columns per row, each with its stored value; the promise with its muted id; a null card as '-'
    expect(cells(html)).toEqual([
      ['scout', 'ops-lead', '#aa000009 soonest deadline although filed last of all', '<due:1000000> Overdue', '-'],
      ['scout', 'release-captain', '#dd000004 due this very second', '<due:2500000> Overdue', 'CARD-4'],
      ['scout', 'ops-lead', '#0a000001 first of the tie: least id', '<due:3000000>', '-'],
      ['scout', 'ops-lead', '#0a000002 second: same deadline and filing time, greater id', '<due:3000000>', '-'],
      ['scout', 'ops-lead', '#c0000001 third: same deadline, filed last', '<due:3000000>', '-'],
    ])
    expect(tags(html).filter(tag => tag.startsWith('<td'))).toHaveLength(25)
    expect(html).toContain('<span class="notes-muted">#aa000009</span>')
    // due this very second is overdue; one second before it is not
    expect(trs.filter(tr => tr.startsWith(' class="notes-row-overdue"')).map(tr => shownIds(`<tr${tr}`)[0])).toEqual(['aa000009', 'dd000004'])
    expect(trs.filter(tr => tr.startsWith('>\n')).map(tr => shownIds(`<tr${tr}`)[0])).toEqual(['0a000001', '0a000002', 'c0000001'])
    expect(html.split(EN['promises.overdue']).length - 1).toBe(2)
    const at = (now: number) => p.render([row({ due_at: 2500 })], now)
    expect([2500, 2501, 3000].map(now => at(now).includes('notes-row-overdue'))).toEqual([true, true, true])
    expect([0, 2499].map(now => at(now).includes('notes-row-overdue'))).toEqual([false, false])
    expect(at(2499)).not.toContain(EN['promises.overdue'])
    // the overdue tag beside the date, in the page's other language too
    expect(page({ lang: 'hu' }).render([row({ due_at: 2500 })], 2500)).toContain(`<span class="notes-due-tag">${HU['promises.overdue']}</span>`)
    // no open row at all: one empty row across the table
    for (const empty of [[], [row({ status: 'done' }), row({ status: 'withdrawn' })]]) {
      expect(p.render(empty, 2500)).toBe(messageRow(EN['promises.empty'])) // one row, one cell, across all five columns
    }
    expect(p.calls).toEqual([]) // rendering fetches nothing
  })

  it('promise_page_escapes_all_stored_fields', async () => {
    const PAYLOAD = '<img src=x onerror="alert(1)"><script>alert(2)</script>'
    const QUOTE = `x" onclick="alert(3)' data-x=' y="z`
    const ESC_PAYLOAD = '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;'
    const ESC_QUOTE = 'x&quot; onclick=&quot;alert(3)&#39; data-x=&#39; y=&quot;z'
    // The translations carry the same markup (a translator's or an attacker's string): also text, never markup.
    const tainted = {
      ...I18N,
      en: {
        ...EN, 'promises.col.agent': PAYLOAD, 'promises.col.to_whom': QUOTE, 'promises.col.what': PAYLOAD, 'promises.col.due': QUOTE,
        'promises.col.card': PAYLOAD, 'promises.overdue': PAYLOAD, 'promises.empty': PAYLOAD, 'promises.loading': PAYLOAD,
        'promises.load_error': PAYLOAD,
      },
    }
    const p = page({ lang: 'en', i18n: tainted })
    const html = p.render([row({ id: QUOTE, agent: PAYLOAD, to_whom: QUOTE, what: PAYLOAD, card_id: PAYLOAD })], 3000) // due now: overdue
    // The tags are the renderer's own and nothing else -- rows, cells, two spans -- and every attribute is one it
    // wrote, with an escaped value: so no element, attribute, handler or link came out of the data.
    const own = /^(<\/?(tr|td|span)>|<tr class="notes-row-overdue">|<span class="notes-(muted|due-tag)">|<td( data-label="[^"<>]*")?( class="notes-(content|muted|assignee)")?>)$/
    expect(tags(html)).toHaveLength(16) // the row, five cells, two spans, and their closing tags
    for (const tag of tags(html)) expect(tag, tag).toMatch(own)
    expect(html).not.toMatch(/<(a|button|form|input|select|textarea|img|script|iframe|svg|link|style|object|embed)\b/i)
    // no handler or URL outside of escaped text: every "on..." is inside an entity-quoted attribute or text
    expect(html).not.toMatch(/\son[a-z]+\s*=\s*["'][^&]/i)
    expect(html).not.toMatch(/javascript:/i)
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<script')
    expect(html).not.toContain('onclick="alert(3)"')
    // the exact row: every stored value escaped, in its cell and in its data-label
    expect(html).toBe(
      `<tr class="notes-row-overdue">
      <td data-label="${ESC_PAYLOAD}" class="notes-assignee">${ESC_PAYLOAD}</td>
      <td data-label="${ESC_QUOTE}">${ESC_QUOTE}</td>
      <td data-label="${ESC_PAYLOAD}" class="notes-content"><span class="notes-muted">#${ESC_QUOTE}</span> ${ESC_PAYLOAD}</td>
      <td data-label="${ESC_QUOTE}">&lt;due:3000000&gt; <span class="notes-due-tag">${ESC_PAYLOAD}</span></td>
      <td data-label="${ESC_PAYLOAD}" class="notes-muted">${ESC_PAYLOAD}</td>
    </tr>`)
    // ... and as text, that is the data as it was stored
    expect(cells(html)).toEqual([[PAYLOAD, QUOTE, `#${QUOTE} ${PAYLOAD}`, `<due:3000000> ${PAYLOAD}`, PAYLOAD]])
    // the message rows carry their translated text the same way: the empty row, and the loading row
    expect(p.render([], 1)).toBe(messageRow(ESC_PAYLOAD))
    const stuck = page({ lang: 'en', i18n: tainted, fetch: () => new Promise(() => {}) }) // an answer that never comes
    const pending = stuck.load()
    expect(stuck.tbody.innerHTML).toBe(messageRow(ESC_PAYLOAD))
    void pending
  })

  it('promise_page_loads_read_only_and_retries', async () => {
    // --- the Notes dispatch starts both loaders, each time, and neither waits for the other
    const dispatch = (notes: () => unknown) => {
      const started: string[] = []
      const ctx: Record<string, unknown> = {
        pages: [{ hidden: false }, { hidden: true }, { hidden: true }],
        navLinks: [{ classList: { toggle() {} }, dataset: {} }],
        document: { getElementById: () => ({ hidden: true }), querySelector: () => ({ classList: { toggle() {} } }) },
        openSidebarGroupForPage: () => {}, stopAgentsBusyPoll: () => {}, stopKanbanRefresh: () => {},
        // what the other pages switchPage reaches for: recorded under their page's name
        loadKanban: () => { started.push('kanban') }, startKanbanRefresh: () => {}, loadOverview: () => { started.push('overview') },
        startAgentsBusyPoll: () => {},
        loadNotesPage: () => { started.push('notes'); return notes() },
        loadOpenPromises: () => { started.push('promises') },
      }
      vm.createContext(ctx)
      vm.runInContext(slice(APP_JS, 'function switchPage(pageId) {', '\n}\n') + '\n}\n', ctx) // closed again
      return { switchPage: ctx.switchPage as (id: string) => void, started }
    }
    const failedNotes = dispatch(() => Promise.reject(new Error('HTTP 500')).catch(() => {})) // the notes request fails
    failedNotes.switchPage('notes')
    failedNotes.switchPage('notes')
    expect(failedNotes.started).toEqual(['notes', 'promises', 'notes', 'promises']) // both, on every visit
    const slowNotes = dispatch(() => new Promise(() => {})) // the notes request never answers
    slowNotes.switchPage('notes')
    expect(slowNotes.started).toEqual(['notes', 'promises']) // the promise list does not wait for it
    const elsewhere = dispatch(() => {})
    elsewhere.switchPage('kanban')
    elsewhere.switchPage('overview')
    expect(elsewhere.started).toEqual(['kanban', 'overview']) // those load their own data; only Notes loads the list
    // the dispatch branch names both loaders and nothing that waits, chains or orders them
    const branch = slice(APP_JS, "if (pageId === 'notes')", '\n')
    expect(branch).toBe("if (pageId === 'notes') { loadNotesPage(); loadOpenPromises() }")

    // --- the loader itself, three visits: a good answer, a failed one, an empty one
    const answers: FetchImpl[] = [
      async () => ok([row({ id: '0000000a', due_at: 3000 }), row({ id: '0000000b', due_at: 1000 })]),
      async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom <b>server text</b>' }) }),
      async () => ok([]),
    ]
    const p = page({ lang: 'en', fetch: url => answers.shift()!(url) })
    expect(p.tbody.innerHTML).toBe('')
    const first = p.load()
    expect(p.tbody.innerHTML).toBe(messageRow(EN['promises.loading'])) // loading, at once
    await first
    expect(shownIds(p.tbody.innerHTML)).toEqual(['0000000b', '0000000a'])
    expect(p.calls).toEqual([{ url: '/api/promises?status=open', init: undefined }])
    const second = p.load()
    expect(p.tbody.innerHTML).toBe(messageRow(EN['promises.loading'])) // a refetch starts with the loading row again
    await second
    expect(p.tbody.innerHTML).toBe(messageRow(EN['promises.load_error']))
    expect(p.tbody.innerHTML).not.toContain('send the report') // no stale rows under the error
    expect(p.tbody.innerHTML).not.toContain('server text') // and nothing the server said
    await p.load()
    expect(p.tbody.innerHTML).toBe(messageRow(EN['promises.empty']))
    // read only: a bare GET each time -- no method, no body, no headers -- and nothing but the one URL
    expect(p.calls).toEqual(Array.from({ length: 3 }, () => ({ url: '/api/promises?status=open', init: undefined })))
    // the block only ever fetches when it is called: no polling, no store, no control
    expect(BLOCK).not.toMatch(/setInterval|setTimeout|requestAnimationFrame|localStorage|sessionStorage/)
    expect(BLOCK).not.toMatch(/method\s*:|['"`](POST|PUT|PATCH|DELETE)['"`]|addEventListener|\.value\b/)
    expect(BLOCK.match(/fetch\(/g)).toHaveLength(1)
    expect(BLOCK).toContain("fetch('/api/promises?status=open')")
    // a page without the table (an older shell) fetches nothing
    const bare = page({ lang: 'en', fetch: async () => ok([row()]), table: false })
    await bare.load()
    expect(bare.calls).toEqual([])
  })

  it('promise_page_ignores_stale_response', async () => {
    type Pending = { resolve: (value: unknown) => void; reject: (reason: unknown) => void }
    const pending: Pending[] = []
    const p = page({ lang: 'en', fetch: () => new Promise((resolve, reject) => { pending.push({ resolve, reject }) }) })
    const shown = () => shownIds(p.tbody.innerHTML)[0] ?? p.tbody.innerHTML

    // two visits, the newest answered first
    const older = p.load()
    const newer = p.load()
    expect(p.tbody.innerHTML).toBe(messageRow(EN['promises.loading']))
    pending[1].resolve(ok([row({ id: '0000000b', what: 'the newer answer' })]))
    await newer
    expect(shown()).toBe('0000000b')
    pending[0].resolve(ok([row({ id: '0000000a', what: 'the older answer' })]))
    await older
    expect(shown()).toBe('0000000b') // the older success did not overwrite the newer result
    expect(p.tbody.innerHTML).not.toContain('the older answer')
    // an older failure does not overwrite a newer result either
    const olderStill = p.load()
    const newest = p.load()
    pending[3].resolve(ok([row({ id: '0000000d' })]))
    await newest
    pending[2].reject(new Error('boom'))
    await olderStill
    expect(shown()).toBe('0000000d')
    expect(p.tbody.innerHTML).not.toContain(EN['promises.load_error'])
    // ... and the other way round: a newer failure stays, an older success arriving late changes nothing
    const late = p.load()
    const failed = p.load()
    pending[5].resolve({ ok: false, status: 503, json: async () => ({}) })
    await failed
    expect(p.tbody.innerHTML).toBe(messageRow(EN['promises.load_error']))
    pending[4].resolve(ok([row({ id: '0000000e', what: 'too late' })]))
    await late
    expect(p.tbody.innerHTML).toBe(messageRow(EN['promises.load_error']))
    expect(p.tbody.innerHTML).not.toContain('too late')
    // nothing is cached: every visit was its own request
    expect(p.calls).toHaveLength(6)
    expect(p.calls.every(c => c.url === '/api/promises?status=open' && c.init === undefined)).toBe(true)
  })

  it('promise_page_handles_bad_response_shapes', async () => {
    const shapes: Array<[string, FetchImpl]> = [
      ['a non-2xx answer', async () => ({ ok: false, status: 500, json: async () => ({ error: 'the server said: <b>boom</b>' }) })],
      // a failed status whose body happens to be a list is still a failure: never drawn as promises ...
      ['a 503 whose body is a list of promises', async () => ({ ok: false, status: 503, json: async () => [row({ id: '0000000a', what: 'not to be shown' })] })],
      // ... and never drawn as "no open promises" either
      ['a 401 whose body is an empty list', async () => ({ ok: false, status: 401, json: async () => [] })],
      ['a 401 without a body', async () => ({ ok: false, status: 401, json: async () => { throw new SyntaxError('Unexpected end of JSON input') } })],
      ['a thrown request', async () => { throw new Error('TypeError: failed to fetch') }],
      ['a rejected request', () => Promise.reject(new Error('offline'))],
      ['invalid JSON', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <') } })],
      ['a JSON object', async () => ok({ error: 'not a list' })],
      ['JSON null', async () => ok(null)],
      ['a JSON string', async () => ok('[]')],
      ['JSON false', async () => ok(false)],
      ['a JSON number', async () => ok(0)],
    ]
    for (const [lang, text] of [['en', EN['promises.load_error']], ['hu', HU['promises.load_error']]] as const) {
      for (const [what, impl] of shapes) {
        const p = page({ lang, fetch: impl })
        await p.load() // resolves: no rejection, no crash
        expect(p.tbody.innerHTML, `${lang}: ${what}`).toBe(messageRow(text))
        expect(p.calls, `${lang}: ${what}`).toEqual([{ url: '/api/promises?status=open', init: undefined }])
      }
    }
    // instead of stale data: rows that were on the page go when the next answer is unusable ...
    const answers: FetchImpl[] = [async () => ok([row({ what: 'yesterday\'s promise' })]), async () => ({ ok: false, status: 401 })]
    const p = page({ lang: 'en', fetch: url => answers.shift()!(url) })
    await p.load()
    expect(p.tbody.innerHTML).toContain('yesterday&#39;s promise')
    await p.load()
    expect(p.tbody.innerHTML).toBe(messageRow(EN['promises.load_error']))
    // ... and a later good answer is drawn again: nothing is remembered, not even a failure
    p.setFetch(async () => ok([row({ id: '0000000f', what: 'fresh' })]))
    await p.load()
    expect([shownIds(p.tbody.innerHTML), p.tbody.innerHTML.includes('fresh')]).toEqual([['0000000f'], true])
    // a list that holds things other than rows does not crash: what is not an open promise is skipped
    const junk = page({ lang: 'en', fetch: async () => ok([null, undefined, 'x', 7, {}, [], { status: 'done' }, row({ id: '0000000a' })]) })
    await junk.load()
    expect(shownIds(junk.tbody.innerHTML)).toEqual(['0000000a'])
    expect(tags(junk.tbody.innerHTML).filter(tag => tag.startsWith('<tr'))).toHaveLength(1)
    // with no translation available at all (a dictionary that lacks the keys), the page still shows text
    const untranslated = page({ lang: 'en', i18n: { en: {}, hu: {} }, fetch: async () => ok({}) })
    await untranslated.load()
    expect(untranslated.tbody.innerHTML).toBe(messageRow('promises.load_error'))
  })

  it('promise_page_due_uses_seconds_and_locale', async () => {
    const p = page({ lang: 'en', nowMs: 1_800_000_123_456 })
    // due_at is UTC Unix seconds: times a thousand for the Date constructor
    expect(p.formatDue(1_893_456_000)).toBe('<due:1893456000000>')
    expect(p.dateCalls).toEqual([{ ms: 1_893_456_000_000, locale: 'en-GB', options: OPTIONS }])
    expect(Object.keys(p.dateCalls[0]!.options as object)).toEqual(['year', 'month', 'day', 'hour', 'minute'])
    // English shows en-GB, every other language (and none at all) hu-HU
    p.window._lang = 'hu'
    expect(p.formatDue(0)).toBe('<due:0>')
    delete p.window._lang
    expect(p.formatDue(1)).toBe('<due:1000>')
    expect(p.dateCalls.slice(1).map(c => c.locale)).toEqual(['hu-HU', 'hu-HU'])
    // in the browser's own timezone (no timeZone is ever passed), and from seconds only: no date text is parsed
    expect(JSON.stringify(p.dateCalls)).not.toContain('timeZone')
    expect(BLOCK).not.toMatch(/timeZone|Date\.parse|new Date\(\s*["'`]|toLocaleDateString|toISOString|getTimezoneOffset/)
    // through the renderer: one Date per open row, for its own due_at, in row order
    const html = p.render([
      row({ id: '0000000a', due_at: 1_893_456_000 }),
      row({ id: 'bb000005', due_at: 1, status: 'done' }), // closed: never formatted
      row({ id: '0000000b', due_at: 1_800_000_123 }),
    ], 1_800_000_123)
    expect(p.dateCalls.slice(3).map(c => c.ms)).toEqual([1_800_000_123_000, 1_893_456_000_000])
    expect(p.dateCalls.slice(3).map(c => [c.locale, c.options])).toEqual([['hu-HU', OPTIONS], ['hu-HU', OPTIONS]])
    expect(cells(html).map(c => c[3])).toEqual(['<due:1800000123000> Lejárt', '<due:1893456000000>']) // due this very second is overdue
    // through the loader: "now" is the clock in seconds, so a deadline still ahead is not overdue
    p.setFetch(async () => ok([row({ id: '0000000a', due_at: 1_800_000_123 })]))
    await p.load()
    expect(p.tbody.innerHTML).toContain('<span class="notes-due-tag">Lejárt</span>')
    p.setFetch(async () => ok([row({ id: '0000000a', due_at: 1_800_000_124 })]))
    await p.load()
    expect(p.tbody.innerHTML).not.toContain('notes-due-tag')
    expect(p.calls.map(c => c.url)).toEqual(['/api/promises?status=open', '/api/promises?status=open'])
  })

  it('promise_page_has_bilingual_read_only_markup', () => {
    // --- the markup, on the Notes page: right after the active notes table, right before the deleted ones
    const pageAt = INDEX_HTML.indexOf('id="notesPage"')
    const tableAt = INDEX_HTML.indexOf('id="notesTbody"')
    const sectionAt = INDEX_HTML.indexOf('<section id="openPromisesSection">')
    const sectionEnd = INDEX_HTML.indexOf('</section>', sectionAt) + '</section>'.length
    const deletedAt = INDEX_HTML.indexOf('<details class="notes-deleted" id="notesDeleted">')
    const nextPageAt = INDEX_HTML.indexOf('<!-- === Archived Cards Page ===')
    expect([pageAt, tableAt, sectionAt, deletedAt, nextPageAt].every(i => i >= 0)).toBe(true)
    expect(pageAt).toBeLessThan(tableAt)
    expect(tableAt).toBeLessThan(sectionAt)
    expect(sectionAt).toBeLessThan(deletedAt)
    expect(deletedAt).toBeLessThan(nextPageAt) // inside notesPage, before the page ends
    // the active notes table closes, then the section; the section, then the deleted notes
    expect(INDEX_HTML.slice(INDEX_HTML.lastIndexOf('<tbody', tableAt), sectionAt).replace(/<!--[^>]*-->/g, '').replace(/\s+/g, ' ').trim())
      .toBe('<tbody id="notesTbody"></tbody> </table> </div>')
    expect(INDEX_HTML.slice(sectionEnd, deletedAt).replace(/\s+/g, ' ').trim()).toBe('')
    const section = INDEX_HTML.slice(sectionAt, sectionEnd)
    // one section, one heading, one table that reuses the notes table's classes, five columns in order
    expect(INDEX_HTML.match(/id="openPromisesSection"/g)).toHaveLength(1)
    expect(INDEX_HTML.match(/id="openPromisesTbody"/g)).toHaveLength(1)
    expect(tags(section)).toEqual([
      '<section id="openPromisesSection">',
      '<h2 data-i18n="promises.title">', '</h2>',
      '<div class="ssh-table-wrap notes-table-wrap">', '<table class="ssh-table notes-table">', '<thead>', '<tr>',
      '<th data-i18n="promises.col.agent">', '</th>',
      '<th data-i18n="promises.col.to_whom">', '</th>',
      '<th data-i18n="promises.col.what">', '</th>',
      '<th data-i18n="promises.col.due">', '</th>',
      '<th data-i18n="promises.col.card">', '</th>',
      '</tr>', '</thead>', '<tbody id="openPromisesTbody">', '</tbody>', '</table>', '</div>', '</section>',
    ])
    // read only: no form, control, button, link, editable field or inline handler anywhere in the section
    expect(section).not.toMatch(/<(form|input|button|select|textarea|a|label|option|iframe|script|link|style)\b/i)
    expect(section).not.toMatch(/\b(href|action|form|src|contenteditable|onclick|on[a-z]+)\s*=|javascript:/i)
    expect(section).not.toMatch(/style=/)
    // its static text is the Hungarian dictionary's, the page's own language before any switch
    expect(section).toContain(`<h2 data-i18n="promises.title">${HU['promises.title']}</h2>`)
    for (const col of ['agent', 'to_whom', 'what', 'due', 'card']) {
      expect(section).toContain(`<th data-i18n="promises.col.${col}">${HU[`promises.col.${col}`]}</th>`)
    }

    // --- both dictionaries carry exactly the prescribed texts, and nothing else under `promises.`
    const ENGLISH = {
      'promises.title': 'Open promises', 'promises.col.agent': 'Promiser', 'promises.col.to_whom': 'To whom', 'promises.col.what': 'Promise',
      'promises.col.due': 'Due', 'promises.col.card': 'Card', 'promises.empty': 'No open promises.', 'promises.loading': 'Loading promises...',
      'promises.load_error': 'Could not load promises.', 'promises.overdue': 'Overdue',
    }
    const HUNGARIAN = {
      'promises.title': 'Nyitott ígéretek', 'promises.col.agent': 'Ígérettevő', 'promises.col.to_whom': 'Kinek', 'promises.col.what': 'Ígéret',
      'promises.col.due': 'Határidő', 'promises.col.card': 'Kártya', 'promises.empty': 'Nincs nyitott ígéret.',
      'promises.loading': 'Ígéretek betöltése...', 'promises.load_error': 'Az ígéretek nem tölthetők be.', 'promises.overdue': 'Lejárt',
    }
    const KEYS = Object.keys(ENGLISH)
    expect(Object.fromEntries(KEYS.map(k => [k, EN[k]]))).toEqual(ENGLISH)
    expect(Object.fromEntries(KEYS.map(k => [k, HU[k]]))).toEqual(HUNGARIAN)
    for (const dict of [EN, HU]) {
      expect(Object.keys(dict).filter(k => k.startsWith('promises.')).sort()).toEqual([...KEYS].sort())
      for (const k of KEYS) expect(dict[k].trim(), k).not.toBe('') // nonempty in both
    }
    // every key the markup and the block name is one of them: the heading, the five columns, and the texts
    expect([...section.matchAll(/data-i18n="([^"]+)"/g)].map(m => m[1])).toEqual(['promises.title', 'promises.col.agent', 'promises.col.to_whom', 'promises.col.what', 'promises.col.due', 'promises.col.card'])
    expect([...new Set([...BLOCK.matchAll(/t\('(promises\.[a-z_.]+)'\)/g)].map(m => m[1]))].sort())
      .toEqual(['promises.col.agent', 'promises.col.card', 'promises.col.due', 'promises.empty', 'promises.col.to_whom', 'promises.col.what', 'promises.load_error', 'promises.loading', 'promises.overdue'].sort())
    expect(BLOCK.match(/\bt\(/g)).toHaveLength(9) // every text it shows is one of those keys, in single quotes

    // --- the block itself: delimited by its two comments, once each, right before the Notes section, and
    // made of exactly the three functions and the sequence counter -- bringing no styling of its own
    expect(APP_JS.split(BLOCK_START).length - 1).toBe(1)
    expect(APP_JS.split(BLOCK_END).length - 1).toBe(1)
    expect(APP_JS.slice(APP_JS.indexOf(BLOCK_END), APP_JS.indexOf('// === Team notes ("Jegyzetek") ===')))
      .toBe(`${BLOCK_END}\n\n// ============================================================\n`)
    expect(BLOCK.match(/^(?:async )?function \w+/gm)).toEqual(['function formatPromiseDue', 'function renderOpenPromises', 'async function loadOpenPromises'])
    expect(BLOCK).toContain('let promisesLoadSequence = 0')
    expect(BLOCK.match(/\/\*\*?[\s\S]*?\*\//g)).toBeNull() // comments only, no code switched off
    for (const [, cls] of BLOCK.matchAll(/class="([^"]+)"/g)) {
      for (const c of cls!.split(' ')) expect(['notes-row-overdue', 'notes-empty', 'notes-assignee', 'notes-content', 'notes-muted', 'notes-due-tag'], c).toContain(c)
    }
    // and no page, modal or form of its own was added for promises
    expect(APP_JS).not.toMatch(/\b[pP]romise(?:s)?(?:Page|Modal|Form|Dialog)\b/)
    expect(INDEX_HTML.match(/id="[^"]*[pP]romise[^"]*"/g)).toEqual(['id="openPromisesSection"', 'id="openPromisesTbody"'])
  })
})
