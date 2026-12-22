// DESKTOPLEASE1206 (phase 2): the Vault page's desktops section, the owner's view of /api/desktops. Pinned: it sits on
// the Vault page between the web logins and the SSH key store with its texts in both languages; the endpoint URL is a
// new-password field the page never fills back and sends only when one was typed; a new desktop allows nobody until
// an agent is ticked, and the main agent can be ticked too; the id is set once; every value on a card is escaped; the
// lease expiry (unix seconds from the API) is shown as a date; revoke and delete use the owner routes; no dash in copy.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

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
const SECTION = between(HTML, '<!-- === Desktops section (DESKTOPLEASE1206) === -->', '<!-- === SSH Key Store section === -->')
const JS = between(APP, '// --- Desktops (DESKTOPLEASE1206) ---', '// --- Web logins (VAULTLOGIN1112) ---')
const keysOf = (lang: string) => new Map([...lang.matchAll(/^  '(vault\.desktop\.[^']+)':\s*'((?:[^'\\]|\\.)*)'/gm)].map((m) => [m[1]!, m[2]!]))

describe('the desktops section of the Vault page', () => {
  it('is on the Vault page after the web logins, and its JS was found and is loaded with the page', () => {
    expect(SECTION.length).toBeGreaterThan(500)
    expect(PAGE).toContain('id="desktopSection"')
    const web = PAGE.indexOf('id="webLoginSection"')
    const desk = PAGE.indexOf('id="desktopSection"')
    expect(web).toBeGreaterThan(0)
    expect(desk).toBeGreaterThan(web)
    expect(JS.length).toBeGreaterThan(1000)
    expect(APP).toContain('loadSshKeys(), loadSshServers(), loadWebLogins(), loadDesktops()')
  })

  it('every key the section and its JS use exists in Hungarian and in English, and the two sets are equal', () => {
    const used = new Set([...(SECTION + JS).matchAll(/vault\.desktop\.[a-z0-9_.-]+/g)].map((m) => m[0]))
    const hu = keysOf(HU)
    const en = keysOf(EN)
    expect(used.size).toBeGreaterThan(15)
    for (const k of used) {
      expect(hu.has(k), `hu ${k}`).toBe(true)
      expect(en.has(k), `en ${k}`).toBe(true)
    }
    expect([...hu.keys()].sort()).toEqual([...en.keys()].sort())
  })

  it('no em or en dash in the copy', () => {
    const copy = [...keysOf(HU).values(), ...keysOf(EN).values(), SECTION].join('\n')
    expect(copy).not.toMatch(/[–—]/)
  })

  it('the endpoint is a new-password field that the page never fills back and clears on close', () => {
    expect(SECTION).toMatch(/<input type="password" id="desktopEndpointInput"[^>]*autocomplete="new-password"/)
    expect(JS).toContain("endpoint.value = ''")
    // Nothing the page fetched is ever read as an endpoint: the owner view has no endpoint, only hasEndpoint.
    expect(JS).not.toMatch(/(?:entry|d|desktop|e)\.endpointUrl/)
    expect(JS).toContain("document.getElementById('desktopEndpointInput').value = ''")
  })

  it('a save sends the endpoint only when one was typed, and the id only for a new desktop', () => {
    expect(JS).toContain('if (endpointUrl) body.endpointUrl = endpointUrl')
    expect(JS).toContain('if (!isEdit) body.id = id')
    expect(JS).not.toMatch(/body\s*=\s*\{[^}]*(?:endpointUrl|\bid\b)/)
    expect(JS).toContain("method: isEdit ? 'PATCH' : 'POST'")
  })

  it('the id is set once: the field is locked on edit', () => {
    expect(SECTION).toMatch(/<input type="text" id="desktopIdInput"/)
    expect(JS).toContain('idInput.disabled = !!entry')
  })

  it('the agent checkboxes start unchecked for a new desktop, the main agent is not offered, and the hint says an empty list means nobody', () => {
    expect(JS).toContain('_renderDesktopAgentChecks(entry ? entry.allowedAgents || [] : [])')
    expect(JS).toContain('_desktopAgents = names.filter(n => n !== mainAgentId())')
    expect(keysOf(HU).get('vault.desktop.form.agents_hint')).toBe('Ha egy ügynök sincs bejelölve, az asztalt senki nem bérelheti.')
  })

  it('an edit keeps every agent already allowed: one the agent list no longer names, or all of them when the list failed, stays a ticked box', () => {
    // Run the real render function: the save sends exactly the ticked boxes, so an allowed agent without a box
    // would be dropped from the allowlist by any unrelated edit (a new label, the disabled flag, a new endpoint).
    const src = between(JS, 'function _renderDesktopAgentChecks(', '\nfunction openDesktopForm')
    expect(src.length).toBeGreaterThan(100)
    const esc = (s: unknown) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    const render = (agents: string[], checked: string[]) => {
      const box = { innerHTML: '' }
      const run = new Function('document', '_desktopAgents', 'mainAgentId', 'escapeHtml', 't', 'checked',
        `${src}\n_renderDesktopAgentChecks(checked)`)
      run({ getElementById: () => box }, agents, () => 'main', esc, (k: string) => k, checked)
      const boxes = [...box.innerHTML.matchAll(/<input type="checkbox" value="([^"]*)"( checked)?>/g)]
      return { html: box.innerHTML, all: boxes.map((m) => m[1]), ticked: boxes.filter((m) => m[2]).map((m) => m[1]) }
    }
    const gone = render(['a'], ['a', 'ghost'])
    expect(gone.all).toEqual(['a', 'ghost'])
    expect(gone.ticked).toEqual(['a', 'ghost'])
    const failed = render([], ['a', 'b'])
    expect(failed.ticked).toEqual(['a', 'b'])
    const fresh = render(['a'], [])
    expect(fresh.all).toEqual(['a'])
    expect(fresh.ticked).toEqual([])
    // An old row that still allows the main agent: no box for it, so the next save drops it.
    const old = render(['a'], ['main', 'a'])
    expect(old.all).toEqual(['a'])
    const none = render([], [])
    expect(none.all).toEqual([])
    expect(none.html).toContain('vault.desktop.form.no_agents')
  })

  it('the main agent is never offered, and a failing agent list still shows the desktops', async () => {
    // Run the real load function with a stubbed fetch: the main agent has no desktop proxy (the server refuses it),
    // and a failed agent list must not keep the desktops from being drawn.
    const src = between(JS, 'async function loadDesktops(', '\nfunction renderDesktops')
    expect(src.length).toBeGreaterThan(100)
    const load = async (agents: () => Promise<unknown>) => {
      let drawn = 0
      const fetchStub = (url: string) => url === '/api/desktops'
        ? Promise.resolve({ ok: true, json: async () => ({ desktops: [{ id: 'd1' }] }) })
        : agents()
      const run = new Function('fetch', 'mainAgentId', 'renderDesktops',
        `let _desktops = []\nlet _desktopAgents = []\n${src}\nreturn loadDesktops().then(() => ({ _desktops, _desktopAgents }))`)
      const out = await run(fetchStub, () => 'main', () => { drawn++ })
      return { ...out, drawn }
    }
    const ok = await load(() => Promise.resolve({ ok: true, json: async () => [{ name: 'a' }, { name: 'main' }] }))
    expect(ok._desktopAgents).toEqual(['a'])
    for (const failing of [
      () => Promise.resolve({ ok: false, json: async () => ({ error: 'x' }) }),
      () => Promise.reject(new Error('network')),
      () => Promise.resolve({ ok: true, json: async () => { throw new Error('bad json') } }),
    ]) {
      const r = await load(failing)
      expect(r._desktopAgents).toEqual([])
      expect(r._desktops).toEqual([{ id: 'd1' }])
      expect(r.drawn).toBe(1)
    }
  })

  it('the disabled flag is a checkbox the save always sends', () => {
    expect(SECTION).toMatch(/<input type="checkbox" id="desktopDisabledInput"/)
    expect(JS).toContain("disabled: document.getElementById('desktopDisabledInput').checked")
  })

  it('every value a card shows is escaped', () => {
    for (const v of ['d.id', 'd.label', 'd.lease.agent']) expect(JS, v).toContain(`escapeHtml(${v}`)
    // No value of a desktop goes into the markup unescaped (a condition such as `${d.lease ? ... : ''}` is fine).
    expect(JS).not.toMatch(/\$\{\s*\(?\s*d(?:\.\w+)+\s*\)?\s*(?:\}|\|\||\?\?)/)
  })

  it('the lease expiry comes in unix seconds and is shown as a date; a missing endpoint and a disabled desktop are marked', () => {
    expect(JS).toContain('new Date(d.lease.expiresAt * 1000)')
    expect(JS).toContain("t('vault.desktop.card.no_endpoint')")
    expect(JS).toContain("t('vault.desktop.card.disabled')")
    expect(JS).toContain("t('vault.desktop.card.free')")
  })

  it('the owner routes: list, create, change, delete and revoke after a confirm, revoke only on a leased desktop', () => {
    expect(JS).toContain("fetch('/api/desktops')")
    expect(JS).toContain("isEdit ? `/api/desktops/${encodeURIComponent(_desktopEditingId)}` : '/api/desktops'")
    expect(JS).toMatch(/fetch\(`\/api\/desktops\/\$\{encodeURIComponent\(btn\.dataset\.id\)\}`, \{ method: 'DELETE' \}\)/)
    expect(JS).toMatch(/fetch\(`\/api\/desktops\/\$\{encodeURIComponent\(btn\.dataset\.id\)\}\/revoke`, \{ method: 'POST' \}\)/)
    expect(JS).toMatch(/confirmDialog\(\{\s*title: t\('vault\.desktop\.confirm\.delete_title'\)/)
    expect(JS).toMatch(/confirmDialog\(\{\s*title: t\('vault\.desktop\.confirm\.revoke_title'\)/)
    expect(JS).toMatch(/\$\{\s*d\.lease\s*\?[\s\S]{0,600}?desktop-revoke-btn/)
  })

  it('phase 3b: after a save, a delete or a revoke the section names the agents to restart, as plain text', () => {
    expect(SECTION).toMatch(/<div class="web-login-note" id="desktopRestartNote" hidden><\/div>/)
    const fn = between(JS, 'function _showDesktopRestartNote(agents) {', '\n}\n')
    expect(fn.length).toBeGreaterThan(100)
    expect(fn).toContain("document.getElementById('desktopRestartNote')")
    expect(fn).toContain('if (!Array.isArray(agents) || agents.length === 0) { note.hidden = true; note.textContent = \'\'; return }')
    expect(fn).toContain("note.textContent = t('vault.desktop.restart_note', { agents: agents.join(', ') })")
    expect(fn).toContain('note.hidden = false')
    expect(fn).not.toContain('innerHTML')
    // Once after the save (create or change), once after the delete and once after a revoke (review #3357 G: the
    // holder leaves allowedAgents, so its proxy goes at the next restart); DESKTOPPAIR1207 adds one after a machine is
    // paired and one after its pairing is withdrawn. Each is pinned to its own success toast, so a call that slips into
    // an error branch fails here even though the count stays 5.
    expect(JS.match(/_showDesktopRestartNote\(data\.restartAgents\)/g)).toHaveLength(5)
    expect(JS).toMatch(/showToast\(t\('vault\.desktop\.toast\.saved'\), 'success'\)\s*\n\s*_showDesktopRestartNote\(data\.restartAgents\)/)
    expect(JS).toMatch(/showToast\(t\('vault\.desktop\.toast\.deleted'\), 'success'\)\s*\n\s*_showDesktopRestartNote\(data\.restartAgents\)/)
    expect(JS).toMatch(/showToast\(t\('vault\.desktop\.toast\.revoked'\), 'success'\)\s*\n\s*_showDesktopRestartNote\(data\.restartAgents\)/)
    expect(JS).toMatch(/showToast\(t\(data\.replaced \? 'vault\.desktop\.pair\.toast\.repaired' : 'vault\.desktop\.pair\.toast\.paired'\), 'success'\)\s*\n\s*_showDesktopRestartNote\(data\.restartAgents\)/)
    expect(JS).toMatch(/showToast\(t\(data\.sessionsEnded === null \? 'vault\.desktop\.toast\.unpaired_live' : 'vault\.desktop\.toast\.unpaired'\), 'success'\)\s*\n\s*_showDesktopRestartNote\(data\.restartAgents\)/)
    expect(keysOf(HU).get('vault.desktop.restart_note')).toContain('{agents}')
    expect(keysOf(EN).get('vault.desktop.restart_note')).toContain('{agents}')
  })
})

// DESKTOPLEASE1206 phase 4 (fa92ef22): the optional bearer key and the full-control warning on the Vault page. Pinned:
// the key is a new-password field the page never fills back, clears on close and sends only when one was typed; a
// "remove the stored key" checkbox, shown only for a desktop whose key is stored, sends null; a card marks a stored key;
// the form warns, in both languages and next to the agent checkboxes, that an allowed agent controls the whole machine.
describe('phase 4: the bearer key field and the full-control warning', () => {
  it('the key is a new-password field the page never fills back and clears on close', () => {
    expect(SECTION).toMatch(/<input type="password" id="desktopBearerInput"[^>]*autocomplete="new-password"/)
    expect(JS).toContain("document.getElementById('desktopBearerInput').value = ''")
    expect(JS).not.toMatch(/(?:entry|d|desktop|e)\.bearerKey/)
    const close = between(JS, 'function closeDesktopForm()', '\n}\n')
    expect(close).toContain("document.getElementById('desktopBearerInput').value = ''")
  })

  it('a save sends the key only when one was typed; the remove box sends null and is offered only for a stored key', () => {
    expect(JS).toContain('if (bearerKey) body.bearerKey = bearerKey')
    expect(JS).toContain('else if (removeBearer) body.bearerKey = null')
    expect(JS).not.toMatch(/body\s*=\s*\{[^}]*bearerKey/)
    expect(SECTION).toMatch(/<input type="checkbox" id="desktopBearerRemoveInput"/)
    const open = between(JS, 'function openDesktopForm(id)', '\n}\n')
    expect(open).toContain('entry.hasBearerKey')
    expect(open).toContain('desktopBearerRemoveInput')
  })

  it('a card marks a desktop whose key is stored', () => {
    const render = between(JS, 'function renderDesktops()', '\n}\n')
    expect(render).toContain('d.hasBearerKey')
    expect(render).toContain("t('vault.desktop.card.bearer_key')")
  })

  it('the form warns, in both languages and next to the agent checkboxes, that an allowed agent controls the whole machine', () => {
    const agents = between(SECTION, 'data-i18n="vault.desktop.form.agents"', 'id="desktopDisabledInput"')
    expect(agents).toContain('data-i18n="vault.desktop.form.control_warning"')
    for (const lang of [HU, EN]) {
      const w = keysOf(lang).get('vault.desktop.form.control_warning') ?? ''
      for (const word of ['PowerShell', 'Registry']) expect(w, word).toContain(word)
    }
    expect(keysOf(HU).get('vault.desktop.form.control_warning')).toContain('teljes')
    expect(keysOf(EN).get('vault.desktop.form.control_warning')).toContain('whole')
  })
})
