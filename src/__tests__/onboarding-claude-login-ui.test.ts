// ONBSETUPTOKEN1208: the setup wizard's Claude step offers the login (the setup-token relay) first and keeps the paste
// field as the fallback. With the Hostinger AI Router chosen (onbAuthKind=router) the login must not show: it lives in
// #onbClaudeSection, the part the router choice hides. Pins the shipped web/app.js (evaluated from the file).
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const APP = readFileSync(join(__dirname, '../../web/app.js'), 'utf-8')

function extractFn(name: string): string {
  const re = new RegExp(`(?:async )?function ${name}\\s*\\([^)]*\\)\\s*\\{`)
  const m = re.exec(APP)
  if (!m) throw new Error(`${name} missing from web/app.js`)
  let depth = 0
  for (let j = APP.indexOf('{', m.index); j < APP.length; j++) {
    if (APP[j] === '{') depth++
    else if (APP[j] === '}' && --depth === 0) return APP.slice(m.index, j + 1)
  }
  throw new Error(`${name}: unbalanced braces`)
}

// eslint-disable-next-line @typescript-eslint/no-implied-eval
const step1 = new Function(
  `const t = (k) => k; const escapeHtml = (s) => String(s);
   ${extractFn('onbRouterChoiceHtml')}; ${extractFn('onbClaudeLoginHtml')}; ${extractFn('onbStep1Html')}; return onbStep1Html`,
)() as (s: Record<string, unknown>) => string

/** The inner HTML of the element that opens with `open`, by counting <div> depth. */
function inner(html: string, open: string): string {
  const start = html.indexOf(open)
  if (start < 0) throw new Error(`${open} missing`)
  let depth = 0
  const re = /<div\b|<\/div>/g
  re.lastIndex = start
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[0] === '</div>' ? -1 : 1
    if (depth === 0) return html.slice(start + open.length, m.index)
  }
  throw new Error(`${open} not closed`)
}

const ROUTER = { available: true, models: ['m1', 'm2'], defaultModel: 'm1' }

describe('the Claude step markup', () => {
  it('the login, its step and the paste field are all inside #onbClaudeSection, the login first', () => {
    for (const s of [{ claudeAuthPresent: false }, { claudeAuthPresent: false, router: ROUTER }]) {
      const html = step1(s)
      const section = inner(html, '<div id="onbClaudeSection">')
      for (const id of ['onbLoginBtn', 'onbLoginStep', 'onbLoginLink', 'onbLoginUrl', 'onbLoginCode', 'onbLoginCodeBtn', 'onbLoginCancelBtn', 'onbToken']) {
        expect(html.split(`id="${id}"`).length - 1, id).toBe(1)
        expect(section, id).toContain(`id="${id}"`)
      }
      expect(section.indexOf('id="onbLoginBtn"')).toBeLessThan(section.indexOf('id="onbToken"'))
      expect(section).toMatch(/<div id="onbLoginStep" hidden>/)
    }
  })

  it('the router choice and its own section stay outside the Claude section', () => {
    const html = step1({ claudeAuthPresent: false, router: ROUTER })
    const section = inner(html, '<div id="onbClaudeSection">')
    expect(section).not.toContain('onbAuthKind')
    expect(section).not.toContain('onbRouterSection')
    expect(html).toContain('<div id="onbRouterSection" hidden>')
  })

  // HOSTINGERWIZKEY1208: the status names a stored key to the owner's session only; then the field may stay empty.
  it('a stored router key: the section says so and the field stays, with no value in the markup', () => {
    const stored = step1({ claudeAuthPresent: false, router: { ...ROUTER, keyStored: true } })
    expect(stored).toContain('<div id="onbRouterSection" hidden data-key-stored="1">')
    const section = inner(stored, '<div id="onbRouterSection" hidden data-key-stored="1">')
    expect(section).toContain('<div class="onb-hint" id="onbRouterKeyStored">onboarding.router.key_stored</div>')
    expect(section).toContain('<input id="onbRouterKey" type="password"')
    const none = step1({ claudeAuthPresent: false, router: ROUTER })
    expect(none).not.toContain('data-key-stored')
    expect(none).not.toContain('onbRouterKeyStored')
  })

  it('once a credential is stored, no login is offered', () => {
    expect(step1({ claudeAuthPresent: true, agentsRunning: true })).not.toContain('onbLoginBtn')
  })
})

describe('the wiring', () => {
  const wire = extractFn('wireOnboarding')
  const step2 = wire.slice(wire.indexOf('if (step === 2) {'), wire.indexOf('} else if (step === 3) {'))

  it('choosing the router hides the Claude section (and so the login) and ends a login in progress', () => {
    const handler = step2.slice(step2.indexOf("document.querySelectorAll('input[name=\"onbAuthKind\"]')"), step2.indexOf('const onbLoginReset'))
    expect(handler).toContain('if (cs) cs.hidden = router')
    expect(handler).toContain('if (router) onbLoginReset(true)')
    const reset = step2.slice(step2.indexOf('const onbLoginReset'), step2.indexOf('const loginBtn'))
    expect(reset).toContain("fetch('/api/claude-plans/login/cancel', { method: 'POST' })")
  })

  it('the login asks the relay for the wizard target, and the code goes to the relay', () => {
    const start = step2.slice(step2.indexOf("const loginBtn = document.getElementById('onbLoginBtn')"), step2.indexOf('const loginCopyBtn'))
    expect(start).toContain("fetch('/api/claude-plans/login/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target: 'onboarding' }) })")
    const code = step2.slice(step2.indexOf('const loginCodeBtn'), step2.indexOf('const loginCancelBtn'))
    expect(code).toContain("fetch('/api/claude-plans/login/code'")
  })

  it('an empty router field asks for the stored key only when the section says one is stored; a typed key is sent', () => {
    const click = step2.slice(step2.indexOf("if (authBtn) authBtn.addEventListener('click'"), step2.indexOf('const launchBtn'))
    expect(click).toContain("const useStored = router && !routerKey && !!(document.getElementById('onbRouterSection') || { dataset: {} }).dataset.keyStored")
    expect(click).toContain("if (router && !routerKey && !useStored) { onbMsg(t('onboarding.router.key_empty'), true); return }")
    expect(click).toContain('const payload = useStored ? { useStoredRouterKey: true, routerModel } : router ? { routerKey, routerModel } : { token }')
  })

  it('the paste path is still the save button\'s and posts to the wizard\'s own route', () => {
    expect(step2).toContain("fetch('/api/onboarding/claude-auth'")
    expect(step2).toContain("(document.getElementById('onbToken').value || '').trim()")
  })
})

describe('texts', () => {
  it('every new key is in both languages', () => {
    for (const file of ['hu.js', 'en.js']) {
      const src = readFileSync(join(__dirname, '../../web/lang', file), 'utf-8')
      for (const k of ['login_hint', 'login_btn', 'login_cancel', 'paste_fallback']) {
        expect(src, `${file} ${k}`).toMatch(new RegExp(`'onboarding\\.step1\\.${k}': '[^']+'`))
      }
      for (const k of ['router.key_stored', 'auth_err.router_no_stored_key']) {
        expect(src, `${file} ${k}`).toContain(`'onboarding.${k}': '`)
      }
    }
  })
})
