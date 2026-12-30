// AGENTCATALOGLINK1207: the Agent catalog connect box gets the code from marveen.io by the clipboard (Samu 91109, path
// B). Pinned here, out of the real web/app.js source:
//   1. the client reads a link code exactly as the server's normalizeLinkCode does (no stricter pattern);
//   2. the clipboard is read only on the Paste click or from the paste event, and a text that is not a link code goes
//      nowhere: not the field, not the message, not the console;
//   3. the marveen.io page address is one constant, opened in a new tab without opener or Referer;
//   4. every new text is in both languages.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const { normalizeLinkCode } = await import('../web/routes/agent-packages.js')

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf-8')
const APP = read('../../web/app.js')
const BLOCK_START = '// ===================== MIOAGENTB4-1122: Agent catalog'
const BLOCK = APP.slice(APP.indexOf(BLOCK_START), APP.indexOf('function updateCustomModelIdRow(', APP.indexOf(BLOCK_START)))

function lang(code: 'en' | 'hu'): Record<string, string> {
  const ctx: { window: { _i18n?: Record<string, Record<string, string>> } } = { window: {} }
  vm.runInNewContext(read(`../../web/lang/${code}.js`), ctx)
  return ctx.window._i18n![code]
}

type Msg = { className: string; textContent: string }
type Input = { value: string }
type Fns = {
  AGENT_PKG_LINK_PAGE: string
  agentPkgLinkCode: (raw: unknown) => string | null
  agentPkgCanReadClipboard: (win: unknown, nav: unknown) => boolean
  agentCatalogTakePasted: (text: unknown, input: Input, msg: Msg, redeem: () => void) => boolean
  agentCatalogOnPaste: (e: unknown, input: Input, msg: Msg, redeem: () => void) => void
  agentCatalogPasteFromClipboard: (nav: unknown, input: Input, msg: Msg, redeem: () => void) => Promise<boolean>
}

const consoleCalls: unknown[][] = []
function load(dict: Record<string, string>): Fns {
  const t = (k: string) => dict[k] ?? `MISSING:${k}`
  const rec = (...a: unknown[]) => { consoleCalls.push(a) }
  const ctx: Record<string, unknown> = { t, URL, console: { log: rec, info: rec, warn: rec, error: rec, debug: rec } }
  vm.runInNewContext(
    `${BLOCK}\nthis.f = { AGENT_PKG_LINK_PAGE, agentPkgLinkCode, agentPkgCanReadClipboard, agentCatalogTakePasted, agentCatalogOnPaste, agentCatalogPasteFromClipboard }`,
    ctx,
  )
  return ctx.f as Fns
}

const HU = lang('hu')
const EN = lang('en')
const f = load(HU)
const fresh = () => ({ input: { value: '' } as Input, msg: { className: 'ac-msg', textContent: '' } as Msg, calls: { n: 0 } })

describe('the link code reads as on the server (Samu 91109, 1)', () => {
  it.each([
    ['ABCD-EFGH2345'], ['abcd-efgh2345'], ['  ABCDEFGH2345 '], ['ab cd-ef gh 23 45'], ['OIL0-0000ILO1'],
    ['ABCD-EFGH234'], ['ABCD-EFGH23456'], ['ABCD-EFGH234U'], ['ABCD_EFGH2345'], [''], ['x'.repeat(65)],
    ['ABCD\tEFGH\n2345'], ['Kód: ABCD-EFGH2345'],
  ])('%j: client == server', (raw) => {
    expect(f.agentPkgLinkCode(raw)).toBe(normalizeLinkCode(raw))
  })

  it('a non-string is null on both sides', () => {
    for (const v of [null, undefined, 1, {}, []]) {
      expect(f.agentPkgLinkCode(v)).toBeNull()
      expect(normalizeLinkCode(v)).toBeNull()
    }
  })

  it('3000 generated strings: the client and the server agree on every one', () => {
    // A fixed-seed generator, so a failure reproduces. The alphabet holds the Crockford digits, the confusables the
    // server maps (O, I, L) and refuses (U), both cases, blanks, hyphens and a separator the server refuses (_).
    let seed = 1207
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZabcdefghjkmnpqrstvwxyzOoIiLlUu -_\t'
    let codes = 0
    for (let i = 0; i < 3000; i++) {
      const len = i % 3 === 0 ? 13 : Math.floor(rnd() * 70)
      let s = ''
      for (let j = 0; j < len; j++) s += alphabet[Math.floor(rnd() * alphabet.length)]
      if (i % 3 === 0) s = s.replace(/[ _\t]/g, '').slice(0, 4) + '-' + s.replace(/[ _\t-]/g, '').slice(4, 12)
      const server = normalizeLinkCode(s)
      expect(f.agentPkgLinkCode(s), JSON.stringify(s)).toBe(server)
      if (server) codes++
    }
    expect(codes).toBeGreaterThan(100) // the run really covered accepted codes, not only refusals
  })
})

describe('a pasted text: a code connects, anything else goes nowhere (Samu 91109, 2)', () => {
  it('a code (with spaces, lower case) lands in the field in its canonical form and connects once', () => {
    const { input, msg, calls } = fresh()
    expect(f.agentCatalogTakePasted(' abcd efgh 2345 ', input, msg, () => { calls.n++ })).toBe(true)
    expect(input.value).toBe('ABCD-EFGH2345')
    expect(calls.n).toBe(1)
    expect(msg.textContent).toBe('')
  })

  it.each([
    ['my bank password: Hunter2!'],
    ['https://app.marveen.io/machines?x=1'],
    ['ABCD-EFGH234U'],
    [''],
  ])('%j: not in the field, not in the message, not on the console, no connect', (text) => {
    const { input, msg, calls } = fresh()
    consoleCalls.length = 0
    expect(f.agentCatalogTakePasted(text, input, msg, () => { calls.n++ })).toBe(false)
    expect(input.value).toBe('')
    expect(calls.n).toBe(0)
    expect(msg.textContent).toBe(HU['agentCatalog.connect.paste_not_code'])
    if (text) expect(msg.textContent).not.toContain(text)
    expect(consoleCalls).toEqual([])
  })

  it('the paste event: the default insert is always cancelled; the text comes from the event', () => {
    for (const [text, connects] of [['ABCD-EFGH2345', true], ['some other text', false]] as const) {
      const { input, msg, calls } = fresh()
      let prevented = 0
      const e = { preventDefault: () => { prevented++ }, clipboardData: { getData: (k: string) => (k === 'text' ? text : '') } }
      f.agentCatalogOnPaste(e, input, msg, () => { calls.n++ })
      expect(prevented).toBe(1)
      expect(calls.n).toBe(connects ? 1 : 0)
      expect(input.value).toBe(connects ? 'ABCD-EFGH2345' : '')
    }
  })

  it('a paste event without clipboard data says so and changes nothing', () => {
    const { input, msg, calls } = fresh()
    f.agentCatalogOnPaste({ preventDefault: () => {} }, input, msg, () => { calls.n++ })
    expect(input.value).toBe('')
    expect(calls.n).toBe(0)
    expect(msg.textContent).toBe(HU['agentCatalog.connect.paste_not_code'])
  })

  it('the Paste button: a code connects; a refused read is its own fixed sentence; other text goes nowhere', async () => {
    let r = fresh()
    expect(await f.agentCatalogPasteFromClipboard({ clipboard: { readText: async () => 'abcdefgh2345' } }, r.input, r.msg, () => { r.calls.n++ })).toBe(true)
    expect([r.input.value, r.calls.n]).toEqual(['ABCD-EFGH2345', 1])

    r = fresh()
    consoleCalls.length = 0
    expect(await f.agentCatalogPasteFromClipboard({ clipboard: { readText: async () => { throw new Error('NotAllowedError: secret detail') } } }, r.input, r.msg, () => { r.calls.n++ })).toBe(false)
    expect([r.input.value, r.calls.n, r.msg.textContent]).toEqual(['', 0, HU['agentCatalog.connect.paste_failed']])
    expect(consoleCalls).toEqual([])

    r = fresh()
    expect(await f.agentCatalogPasteFromClipboard({ clipboard: { readText: async () => 'private note 42' } }, r.input, r.msg, () => { r.calls.n++ })).toBe(false)
    expect([r.input.value, r.calls.n]).toEqual(['', 0])
    expect(r.msg.textContent).not.toContain('private note')
  })

  it('the clipboard is read in one place only, and that place is the Paste button handler', () => {
    const reads = [...APP.matchAll(/clipboard\.readText\(/g)].length
    expect(reads).toBe(1)
    const fnAt = APP.indexOf('async function agentCatalogPasteFromClipboard(')
    expect(APP.indexOf('clipboard.readText(')).toBeGreaterThan(fnAt)
    expect(APP.indexOf('clipboard.readText(')).toBeLessThan(APP.indexOf('\n}\n', fnAt))
    // the only caller is the button's click handler
    const callers = [...APP.matchAll(/agentCatalogPasteFromClipboard\(globalThis\.navigator/g)].map((m) => m.index!)
    expect(callers).toHaveLength(1)
    expect(APP.slice(callers[0] - 160, callers[0])).toContain("t('agentCatalog.connect.paste'), () =>")
  })

  it('the Paste button is offered only in a secure context with the async clipboard API', () => {
    const api = { clipboard: { readText: async () => '' } }
    expect(f.agentPkgCanReadClipboard({ isSecureContext: true }, api)).toBe(true)
    expect(f.agentPkgCanReadClipboard({ isSecureContext: false }, api)).toBe(false)
    expect(f.agentPkgCanReadClipboard({}, api)).toBe(false)
    expect(f.agentPkgCanReadClipboard({ isSecureContext: true }, {})).toBe(false)
    expect(f.agentPkgCanReadClipboard({ isSecureContext: true }, { clipboard: {} })).toBe(false)
  })
})

describe('the marveen.io link (Samu 91109, 3-4)', () => {
  it('one constant, the issuing page, with no query or fragment', () => {
    expect(f.AGENT_PKG_LINK_PAGE).toBe('https://app.marveen.io/machines')
    expect([...APP.matchAll(/app\.marveen\.io/g)]).toHaveLength(2) // the constant and its comment
  })

  it('opens in a new tab without opener and Referer', () => {
    const at = APP.indexOf("const getCode = acEl('a'")
    const block = APP.slice(at, APP.indexOf('box.append(getCode', at))
    expect(block).toContain('getCode.href = AGENT_PKG_LINK_PAGE')
    expect(block).toContain("getCode.target = '_blank'")
    expect(block).toContain("getCode.rel = 'noopener noreferrer'")
  })
})

describe('the new texts (Samu 91109, 6)', () => {
  const keys = ['get_code', 'get_code_hint', 'paste', 'paste_not_code', 'paste_failed'].map((k) => `agentCatalog.connect.${k}`)
  it('every key is in both languages, and the Hungarian has its accents', () => {
    for (const k of keys) {
      expect(HU[k], k).toBeTruthy()
      expect(EN[k], k).toBeTruthy()
      expect(HU[k]).not.toBe(EN[k])
    }
    expect(HU['agentCatalog.connect.paste']).toBe('Beillesztés')
    expect(HU['agentCatalog.connect.paste_not_code']).toMatch(/vágólapon nincs egyszer használatos kód/)
    for (const k of keys) expect(HU[k] + EN[k]).not.toMatch(/—/)
  })

  it('the page uses every new key through t()', () => {
    for (const k of keys) expect(APP).toContain(`t('${k}')`)
  })

  it('a missing key would show: the loaded page resolves them all in English too', () => {
    const en = load(EN)
    const { input, msg } = fresh()
    en.agentCatalogTakePasted('nope', input, msg, () => {})
    expect(msg.textContent).toBe(EN['agentCatalog.connect.paste_not_code'])
  })
})
