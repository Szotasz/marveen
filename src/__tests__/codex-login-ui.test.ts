// CODEXLOGIN1213: the Codex login block of the agent editor. renderCodexLogin is evaluated OUT OF the shipped
// web/app.js against a minimal element stub: the code and the address show only while a device sign-in waits.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const APP = readFileSync(join(__dirname, '../../web/app.js'), 'utf-8')
const HTML = readFileSync(join(__dirname, '../../web/index.html'), 'utf-8')
const HU = readFileSync(join(__dirname, '../../web/lang/hu.js'), 'utf-8')
const EN = readFileSync(join(__dirname, '../../web/lang/en.js'), 'utf-8')

type El = { hidden: boolean, disabled: boolean, textContent: string, href: string }
const IDS = ['codexLoginState', 'codexLoginDevice', 'codexLoginCancelBtn', 'codexLoginLogoutBtn', 'codexLoginLogoutHint', 'codexLoginUrl', 'codexLoginCode', 'codexLoginNext']

function render(): { run: (st: unknown) => void, els: Record<string, El> } {
  const fn = APP.match(/function renderCodexLogin\(st\) \{[\s\S]*?\n\}/)
  if (!fn) throw new Error('renderCodexLogin not found in web/app.js')
  // the link target goes through the shipped safeHref, taken from web/app.js as well
  const href = APP.match(/function safeHref\(raw, \{ relative = false \} = \{\}\) \{[\s\S]*?\n\}/)
  if (!href) throw new Error('safeHref not found in web/app.js')
  const els: Record<string, El> = Object.fromEntries(IDS.map((id) => [id, { hidden: false, disabled: false, textContent: 'stale', href: 'stale' }]))
  const document = { getElementById: (id: string) => els[id] }
  const t = (k: string) => `[${k}]`
  const run = new Function('document', 't', `${href[0]}; ${fn[0]}; return renderCodexLogin`)(document, t)
  return { run, els }
}

describe('the Codex login block', () => {
  // CODEXLOGOUT1213
  it('the sign-out button shows only while signed in and no browser sign-in waits', () => {
    const { run, els } = render()
    run({ loggedIn: true, device: null })
    expect(els.codexLoginLogoutBtn.hidden).toBe(false)
    run({ loggedIn: false, device: null })
    expect(els.codexLoginLogoutBtn.hidden).toBe(true)
    run({ loggedIn: true, device: { status: 'pending', url: 'https://a.test/x', code: 'ABCD-12345' } })
    expect(els.codexLoginLogoutBtn.hidden).toBe(true)
    run(null)
    expect(els.codexLoginLogoutBtn.hidden).toBe(true)
  })

  // CODEXLOGOUT1213 (Samu 97176 a): a running agent is told before the click
  it('a running agent: the button shows but is disabled, and the hint says to stop it first', () => {
    const { run, els } = render()
    run({ loggedIn: true, device: null, running: true })
    expect(els.codexLoginLogoutBtn.hidden).toBe(false)
    expect(els.codexLoginLogoutBtn.disabled).toBe(true)
    expect(els.codexLoginLogoutHint.hidden).toBe(false)
    run({ loggedIn: true, device: null, running: false })
    expect(els.codexLoginLogoutBtn.disabled).toBe(false)
    expect(els.codexLoginLogoutHint.hidden).toBe(true)
    // signed out: nothing to stop for, so no hint either
    run({ loggedIn: false, device: null, running: true })
    expect(els.codexLoginLogoutHint.hidden).toBe(true)
    expect(els.codexLoginLogoutBtn.disabled).toBe(false)
    const hint = HTML.match(/<div id="codexLoginLogoutHint" hidden[^>]*data-i18n="agents\.codexLogin\.logout_running"/)
    expect(hint).not.toBeNull()
    // an inline display would beat the hidden attribute (measured in the browser: the hint showed always)
    expect(hint![0]).not.toMatch(/display\s*:/)
    expect(HTML).toMatch(/id="codexLoginLogoutBtn"[^>]*aria-describedby="codexLoginLogoutHint"/)
  })

  // CODEXLOGOUT1213 (Samu 97176 b, c): the shipped click handler, driven with stubs
  function logoutHarness(opts: { del: { ok: boolean, status: number, body: unknown } | 'throw', after: unknown }) {
    const src = APP.match(/document\.getElementById\('codexLoginLogoutBtn'\)\.addEventListener\('click', async \(e\) => \{[\s\S]*?\n\}\)\n/)
    if (!src) throw new Error('the codexLoginLogoutBtn handler not found in web/app.js')
    const errFn = APP.match(/function codexLoginError\(serverText, ownKey = 'agents\.codexLogin\.failed'\) \{[\s\S]*?\n\}/)![0]
    let handler: ((e: unknown) => Promise<void>) | null = null
    const btn = { disabled: false }
    const document = { getElementById: () => ({ addEventListener: (_: string, h: (e: unknown) => Promise<void>) => { handler = h } }) }
    const toasts: Array<[string, unknown]> = []
    const calls: string[] = []
    const fetch = async (_url: string, init: { method: string }) => {
      calls.push(`fetch ${init.method}`)
      if (opts.del === 'throw') throw new Error('offline')
      const d = opts.del
      return { ok: d.ok, status: d.status, json: async () => d.body }
    }
    const refreshCodexLogin = async () => { calls.push('refresh'); return opts.after }
    const env = {
      document, fetch, refreshCodexLogin, codexLoginPath: (n: string) => `/api/agents/${n}/codex-login`,
      window: { _lang: 'hu' }, currentAgent: { name: 'cx', engine: 'codex' },
      confirmDialog: async () => true, t: (k: string) => `[${k}]`,
      showToast: (m: string, o: unknown) => { calls.push('toast'); toasts.push([m, o]) },
    }
    new Function(...Object.keys(env), `${errFn}; ${src[0]}`)(...Object.values(env))
    return { click: () => handler!({ currentTarget: btn }), toasts, calls }
  }

  it('signed out is announced only when the state, read again AFTER the sign-out, says so', async () => {
    const ok = { ok: true, status: 200, body: { ok: true, loggedIn: false } }
    let h = logoutHarness({ del: ok, after: { loggedIn: false, device: null, running: false } })
    await h.click()
    expect(h.calls).toEqual(['fetch DELETE', 'refresh', 'toast'])
    expect(h.toasts).toEqual([['[agents.codexLogin.logout_done]', 'success']])
    // the server said ok, but the home still holds a login: no success
    h = logoutHarness({ del: ok, after: { loggedIn: true, device: null, running: false } })
    await h.click()
    expect(h.toasts).toEqual([['[agents.codexLogin.logout_failed]', { kind: 'error', duration: 6000 }]])
    // the state could not be read again: no success either
    h = logoutHarness({ del: ok, after: null })
    await h.click()
    expect(h.toasts).toEqual([['[agents.codexLogin.logout_unverified]', { kind: 'warn', duration: 6000 }]])
  })

  it('a failed sign-out says what to do, and the state is read again after it too', async () => {
    const err = 'The Codex sign-out failed (exit code 3). Try again; if it still fails, report this message.'
    let h = logoutHarness({ del: { ok: false, status: 502, body: { ok: false, error: err } }, after: { loggedIn: true, device: null } })
    await h.click()
    expect(h.calls).toEqual(['fetch DELETE', 'refresh', 'toast'])
    expect(h.toasts).toEqual([[`[agents.codexLogin.logout_failed] (${err})`, { kind: 'error', duration: 6000 }]])
    // a 409 (the agent runs, the page was stale): the hint's own sentence, not "try again" (Samu 97231)
    h = logoutHarness({ del: { ok: false, status: 409, body: { error: 'Stop the agent first: a running agent may keep its Codex login until it stops.' } }, after: { loggedIn: true, device: null, running: true } })
    await h.click()
    expect(h.toasts).toEqual([['[agents.codexLogin.logout_running]', { kind: 'error', duration: 6000 }]])
    h = logoutHarness({ del: 'throw', after: null })
    await h.click()
    expect(h.toasts).toEqual([['[agents.codexLogin.logout_failed]', { kind: 'error', duration: 6000 }]])
    for (const lang of [HU, EN]) {
      const line = lang.split('\n').find((l) => l.includes("'agents.codexLogin.logout_failed'"))!
      expect(line).toMatch(/újra|again/)
    }
  })

  it('the sign-out is wired: its button, the confirmation, DELETE on the login path, and both languages', () => {
    expect(HTML).toMatch(/<button[^>]*id="codexLoginLogoutBtn"[^>]*hidden[^>]*data-i18n="agents\.codexLogin\.logout_btn"/)
    const handler = APP.slice(APP.indexOf("document.getElementById('codexLoginLogoutBtn').addEventListener"))
    const body = handler.slice(0, handler.indexOf('\n})\n'))
    expect(body).toContain('await confirmDialog({')
    expect(body.indexOf('if (!confirmed) return')).toBeLessThan(body.indexOf("fetch(codexLoginPath(name), { method: 'DELETE' })"))
    // the start and the stop buttons read the block again, so the disabled sign-out follows the run state
    for (const id of ['agentStartBtn', 'agentStopBtn']) {
      const h = APP.slice(APP.indexOf(`document.getElementById('${id}').addEventListener('click'`))
      expect(h.slice(0, h.indexOf('\n})\n'))).toContain("if (currentAgent.engine === 'codex') refreshCodexLogin(currentAgent.name)")
    }
    for (const k of ['logout_btn', 'logout_title', 'logout_confirm', 'logout_done', 'logout_failed', 'logout_running', 'logout_unverified']) {
      expect(HU).toContain(`'agents.codexLogin.${k}'`)
      expect(EN).toContain(`'agents.codexLogin.${k}'`)
    }
  })

  it('waiting: the address, the code and the cancel button show', () => {
    const { run, els } = render()
    run({ loggedIn: false, device: { status: 'pending', url: 'https://auth.example.test/device', code: 'ABCD-12345' } })
    expect(els.codexLoginState.textContent).toBe('[agents.codexLogin.waiting]')
    expect(els.codexLoginDevice.hidden).toBe(false)
    expect(els.codexLoginCancelBtn.hidden).toBe(false)
    expect(els.codexLoginUrl.textContent).toBe('https://auth.example.test/device')
    expect(els.codexLoginUrl.href).toBe('https://auth.example.test/device')
    expect(els.codexLoginCode.textContent).toBe('ABCD-12345')
  })

  it('any other state clears the code and the address', () => {
    const { run, els } = render()
    run({ loggedIn: false, device: { status: 'pending', url: 'https://a.test/x', code: 'ABCD-12345' } })
    run({ loggedIn: true, device: { status: 'done' } })
    expect(els.codexLoginState.textContent).toBe('[agents.codexLogin.logged_in]')
    expect(els.codexLoginDevice.hidden).toBe(true)
    expect(els.codexLoginCancelBtn.hidden).toBe(true)
    expect(els.codexLoginCode.textContent).toBe('')
    expect(els.codexLoginUrl.textContent).toBe('')
    run({ loggedIn: false, device: null })
    expect(els.codexLoginState.textContent).toBe('[agents.codexLogin.logged_out]')
    run(null)
    expect(els.codexLoginState.textContent).toBe('')
  })

  it('an address that is not https is shown as text, never as a link target', () => {
    const { run, els } = render()
    run({ loggedIn: false, device: { status: 'pending', url: 'javascript:alert(1)', code: 'ABCD-12345' } })
    expect(els.codexLoginUrl.href).toBe('#')
    // plain http passes safeHref, so the https check in front of it is what keeps it out
    run({ loggedIn: false, device: { status: 'pending', url: 'http://auth.example.test/device', code: 'ABCD-12345' } })
    expect(els.codexLoginUrl.href).toBe('#')
    expect(els.codexLoginUrl.textContent).toBe('http://auth.example.test/device')
  })

  it('a server error: in English as it is, on a Hungarian page after its own sentence (Samu 96804)', () => {
    const fn = APP.match(/function codexLoginError\(serverText, ownKey = 'agents\.codexLogin\.failed'\) \{[\s\S]*?\n\}/)
    if (!fn) throw new Error('codexLoginError not found in web/app.js')
    const make = (lang: string) => new Function('window', 't', `${fn[0]}; return codexLoginError`)({ _lang: lang }, (k: string) => `[${k}]`)
    expect(make('en')('The codex program could not be started.')).toBe('The codex program could not be started.')
    expect(make('hu')('The codex program could not be started.')).toBe('[agents.codexLogin.failed] (The codex program could not be started.)')
    expect(make('hu')(undefined)).toBe('[agents.codexLogin.failed]')
    expect(make('en')('')).toBe('[agents.codexLogin.failed]')
    // CODEXLOGOUT1213: the sign-out leads with its own sentence
    expect(make('hu')('The Codex sign-out failed (exit code 3).', 'agents.codexLogin.logout_failed')).toBe('[agents.codexLogin.logout_failed] (The Codex sign-out failed (exit code 3).)')
    expect(APP).not.toMatch(/showToast\([^)]*error \|\| t\('agents\.codexLogin\.failed'\)/)
  })

  it('the markup has every element, and the key is typed into a password field, as for a Claude Code agent (Marveen 96823)', () => {
    for (const id of [...IDS, 'codexLoginDeviceBtn', 'codexLoginApiKey', 'codexLoginKeyBtn']) expect(HTML).toContain(`id="${id}"`)
    const box = HTML.slice(HTML.indexOf('<div id="codexLoginBox"'), HTML.indexOf('id="autoRestartGroup"'))
    expect(box).toMatch(/<input type="password" id="codexLoginApiKey" autocomplete="off"[^>]*maxlength="1024"/)
    expect(box).not.toContain('<select')
  })

  it('the key button sends the typed key, empties the field, and never reads the vault', () => {
    const h = APP.match(/document\.getElementById\('codexLoginKeyBtn'\)\.addEventListener\('click', async \(e\) => \{[\s\S]*?\n\}\)/)
    if (!h) throw new Error('the codexLoginKeyBtn handler not found in web/app.js')
    expect(h[0]).toContain("const key = input.value.trim()")
    expect(h[0]).toContain('body: JSON.stringify({ apiKey: key }),')
    expect(h[0]).toContain("finally { input.value = ''; btn.disabled = false }")
    expect(h[0]).not.toMatch(/vault/i)
    expect(APP).not.toContain('loadCodexLoginVaultIds')
  })

  it('every text key is in both languages', () => {
    const keys = new Set([...APP.matchAll(/t\('(agents\.codexLogin\.[a-z_]+)'\)/g), ...HTML.matchAll(/data-i18n(?:-placeholder)?="(agents\.codexLogin\.[a-z_]+)"/g)].map((m) => m[1]))
    expect(keys.size).toBeGreaterThan(8)
    for (const k of keys) for (const lang of [HU, EN]) expect(lang).toContain(`'${k}':`)
  })

  it('the editor loads the login state for a Codex agent only', () => {
    const open = APP.match(/async function openAgentDetail\(agentName\) \{[\s\S]*?\n\}/)![0]
    expect(open).toContain("  if (currentAgent.engine === 'codex') { refreshCodexLogin(currentAgent.name); document.getElementById('codexLoginApiKey').value = '' }\n")
  })
})
