// VAULTLOGIN1112: the Vault page's web logins section. Pinned: it sits on the Vault page with its texts in both
// languages, the password field is a new-password field the page never fills back, an edit sends the password only
// when one was typed, the agent checkboxes start unchecked, and the copy carries no dash (owner rule) and no
// statement about the password and the browser snapshots (owner decision: "nem kell kiírni sehova").
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { LOGIN_REASONS } from '../web/vault-web-logins.js'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const HTML = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf-8')
const HU = readFileSync(new URL('../../web/lang/hu.js', import.meta.url), 'utf-8')
const EN = readFileSync(new URL('../../web/lang/en.js', import.meta.url), 'utf-8')

const between = (src: string, from: string, to: string) => {
  const i = src.indexOf(from)
  const j = i < 0 ? -1 : src.indexOf(to, i)
  return i < 0 || j < 0 ? '' : src.slice(i, j)
}
const PAGE = between(HTML, '<div class="page" id="vaultPage"', '<!-- === Token Usage Page === -->')
const SECTION = between(HTML, '<!-- === Web logins section (VAULTLOGIN1112) === -->', '<!-- SSH Key Generation modal')
const JS = between(APP, '// --- Web logins (VAULTLOGIN1112) ---', '// --- Vault Page ---')
const keysOf = (lang: string) => new Map([...lang.matchAll(/^  '(vault\.weblogin\.[^']+)':\s*'((?:[^'\\]|\\.)*)'/gm)].map((m) => [m[1]!, m[2]!]))

describe('the web logins section of the Vault page', () => {
  it('is on the Vault page, and its JS was found', () => {
    expect(SECTION.length).toBeGreaterThan(500)
    expect(PAGE).toContain('id="webLoginSection"')
    expect(JS.length).toBeGreaterThan(1000)
    expect(APP).toContain('loadSshServers(), loadWebLogins()')
  })

  it('every key the section and its JS use exists in Hungarian and in English', () => {
    const used = new Set([...(SECTION + JS).matchAll(/vault\.weblogin\.[a-z0-9_.-]+/g)].map((m) => m[0]))
    // The result keys are built from the outcome name.
    used.delete('vault.weblogin.result.')
    // So are the reason keys (VAULTFALSESUCCESS1211): every code the server stores has its text below.
    used.delete('vault.weblogin.reason.')
    const hu = keysOf(HU)
    const en = keysOf(EN)
    expect(used.size).toBeGreaterThan(20)
    for (const k of used) {
      expect(hu.has(k), `hu ${k}`).toBe(true)
      expect(en.has(k), `en ${k}`).toBe(true)
    }
    for (const o of ['success', '2fa', 'wrong', 'unknown', 'origin-mismatch', 'no-form', 'no-user-field', 'browser-unavailable']) {
      expect(hu.has(`vault.weblogin.result.${o}`), o).toBe(true)
      expect(en.has(`vault.weblogin.result.${o}`), o).toBe(true)
    }
    expect(LOGIN_REASONS.length).toBeGreaterThan(0)
    for (const r of LOGIN_REASONS) {
      expect(hu.has(`vault.weblogin.reason.${r}`), r).toBe(true)
      expect(en.has(`vault.weblogin.reason.${r}`), r).toBe(true)
    }
    expect([...hu.keys()].sort()).toEqual([...en.keys()].sort())
  })

  it('no em or en dash in the copy, and no statement about the password and the snapshots', () => {
    const copy = [...keysOf(HU).values(), ...keysOf(EN).values(), SECTION].join('\n')
    expect(copy).not.toMatch(/[–—]/)
    expect(copy).not.toMatch(/ezredmásodperc|millisecond|pillanatkép|snapshot|abszolút garancia|absolute guarantee/i)
  })

  it('the password is a new-password field that the page never fills back', () => {
    expect(SECTION).toMatch(/<input type="password" id="webLoginPassInput"[^>]*autocomplete="new-password"/)
    expect(JS).not.toMatch(/webLoginPassInput'\)\.value = entry/)
    expect(JS).toContain("pass.value = ''")
    expect(JS).not.toMatch(/\.password\b(?!\s*=\s*password)/)
  })

  // ISSUE3756WEBLOGIN1222: this form holds another site's login, so a password manager must not fill or offer to save it.
  it('every field of the form asks the password managers to stay out', () => {
    const inputs = SECTION.match(/<input type="(?:url|text|password)" id="webLogin[^>]*>/g) ?? []
    expect(inputs).toHaveLength(10)
    for (const i of inputs) {
      for (const a of ['data-1p-ignore', 'data-lpignore="true"', 'data-bwignore="true"', 'data-form-type="other"']) expect(i).toContain(a)
      expect(i).toMatch(/autocomplete="(?:off|new-password)"/)
    }
  })

  it('an edit sends the password only when one was typed', () => {
    expect(JS).toContain('if (password) body.password = password')
    expect(JS).not.toMatch(/body\s*=\s*\{[^}]*password/)
  })

  it('the extra field value is a new-password field the page never fills back, sent only when typed', () => {
    expect(SECTION).toMatch(/<input type="password" id="webLoginExtraValueInput"[^>]*autocomplete="new-password"/)
    expect(SECTION).toContain('id="webLoginExtraSelInput"')
    expect(SECTION).toContain('id="webLoginExtraLabelInput"')
    expect(JS).toContain("extraVal.value = ''")
    expect(JS).not.toMatch(/\.extraValue\b(?!\s*=\s*null)/)
    expect(JS).toContain('if (extraValue) Object.assign(body, { extraValue, extraSelector')
    // Removing it is explicit: an emptied selector on an entry that has one.
    expect(JS).toContain('else if (hadExtra && !extraSelector) body.extraValue = null')
  })

  // Szotasz #3379: the card's extra label is owner input; it goes into the card through escapeHtml.
  it('the card escapes the extra label (and the selector shown in its place)', () => {
    const start = APP.indexOf('function renderWebLogins() {')
    const src = APP.slice(start, APP.indexOf('\n}\n', start) + 2)
    expect(src).toContain("escapeHtml(t('vault.weblogin.card.extra', { label: e.extraLabel || e.extraSelector || '' }))")
    const esc = (v: unknown) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
    const tr = (k: string, p: Record<string, string> = {}) => k === 'vault.weblogin.card.extra' ? `+ extra field: ${p.label}` : k
    const render = (entry: Record<string, unknown>): string => {
      // The cards' buttons are wired after the render; nothing to wire in this stub.
      const el = () => ({ innerHTML: '', hidden: false, querySelectorAll: () => [] })
      const els: Record<string, { innerHTML: string; hidden: boolean }> = { webLoginCards: el(), webLoginEmpty: el() }
      const doc = { getElementById: (id: string) => els[id] ?? null }
      const base = { id: 'x', origin: 'https://shop.example.com', username: 'u', allowedAgents: [], locked: false, lastResult: null }
      new Function('document', 'escapeHtml', 't', '_webLogins', '_webLoginResultText', 'window', `${src}; renderWebLogins()`)(
        doc, esc, tr, [{ ...base, ...entry }], (r: string) => r, {})
      return els.webLoginCards!.innerHTML
    }
    const evil = '<img src=x onerror="alert(1)">'
    for (const entry of [{ hasExtra: true, extraLabel: evil, extraSelector: '#c' }, { hasExtra: true, extraLabel: null, extraSelector: evil }]) {
      const html = render(entry)
      expect(html).toContain('web-login-extra')
      expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;')
      expect(html).not.toContain('<img')
    }
  })

  // VAULTFALSESUCCESS1211: a locked entry says in words why it was locked and how to go on; nothing else shows it.
  it('the card shows the lock reason in words only on a locked entry with a known code, escaped', () => {
    const start = APP.indexOf('function renderWebLogins() {')
    const src = APP.slice(start, APP.indexOf('\n}\n', start) + 2)
    const rStart = APP.indexOf('function _webLoginReasonText(reason) {')
    const reasonSrc = APP.slice(rStart, APP.indexOf('\n}\n', rStart) + 2)
    const huText = new Map([...HU.matchAll(/'(vault\.weblogin\.[a-z0-9_.-]+)':\s*'((?:[^'\\]|\\.)*)'/g)].map((m) => [m[1]!, m[2]!]))
    const esc = (v: unknown) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
    const tr = (k: string, p: Record<string, string> = {}) => (huText.get(k) ?? k).replace(/\{(\w+)\}/g, (_m, n: string) => p[n] ?? '')
    const render = (entry: Record<string, unknown>): string => {
      const el = () => ({ innerHTML: '', hidden: false, querySelectorAll: () => [] })
      const els: Record<string, { innerHTML: string; hidden: boolean }> = { webLoginCards: el(), webLoginEmpty: el() }
      const doc = { getElementById: (id: string) => els[id] ?? null }
      const base = { id: 'x', origin: 'https://shop.example.com', username: 'u', allowedAgents: [], locked: false, lastResult: null, lastReason: null }
      new Function('document', 'escapeHtml', 't', '_webLogins', '_webLoginResultText', 'window', `${reasonSrc}; ${src}; renderWebLogins()`)(
        doc, esc, tr, [{ ...base, ...entry }], (r: string) => r, {})
      return els.webLoginCards!.innerHTML
    }
    const locked = render({ locked: true, lastResult: 'unknown', lastReason: 'sign-in-control' })
    expect(locked).toContain('web-login-locked-reason')
    expect(locked).toContain('Zárolva: a belépés után a lapon belépés-gomb maradt, tehát kijelentkezettnek látszott. Nézd meg kézzel')
    expect(locked).toContain('Feloldás')
    expect(render({ locked: false, lastResult: 'unknown', lastReason: 'sign-in-control' })).not.toContain('web-login-locked-reason')
    expect(render({ locked: true, lastResult: 'wrong', lastReason: null })).not.toContain('web-login-locked-reason')
    expect(render({ locked: true, lastResult: 'unknown', lastReason: '<img src=x onerror=alert(1)>' })).not.toContain('web-login-locked-reason')
  })

  it('the agent checkboxes start unchecked for a new entry, and the hint says an empty list means nobody', () => {
    expect(JS).toContain('_renderWebLoginAgentChecks(entry ? entry.allowedAgents || [] : [])')
    expect(keysOf(HU).get('vault.weblogin.form.agents_hint')).toBe('Ha egy ügynök sincs bejelölve, a belépést senki nem használhatja.')
  })
})
