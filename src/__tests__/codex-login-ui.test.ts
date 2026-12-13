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

type El = { hidden: boolean, textContent: string, href: string }
const IDS = ['codexLoginState', 'codexLoginDevice', 'codexLoginCancelBtn', 'codexLoginUrl', 'codexLoginCode']

function render(): { run: (st: unknown) => void, els: Record<string, El> } {
  const fn = APP.match(/function renderCodexLogin\(st\) \{[\s\S]*?\n\}/)
  if (!fn) throw new Error('renderCodexLogin not found in web/app.js')
  // the link target goes through the shipped safeHref, taken from web/app.js as well
  const href = APP.match(/function safeHref\(raw, \{ relative = false \} = \{\}\) \{[\s\S]*?\n\}/)
  if (!href) throw new Error('safeHref not found in web/app.js')
  const els: Record<string, El> = Object.fromEntries(IDS.map((id) => [id, { hidden: false, textContent: 'stale', href: 'stale' }]))
  const document = { getElementById: (id: string) => els[id] }
  const t = (k: string) => `[${k}]`
  const run = new Function('document', 't', `${href[0]}; ${fn[0]}; return renderCodexLogin`)(document, t)
  return { run, els }
}

describe('the Codex login block', () => {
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
    const fn = APP.match(/function codexLoginError\(serverText\) \{[\s\S]*?\n\}/)
    if (!fn) throw new Error('codexLoginError not found in web/app.js')
    const make = (lang: string) => new Function('window', 't', `${fn[0]}; return codexLoginError`)({ _lang: lang }, (k: string) => `[${k}]`)
    expect(make('en')('The codex program could not be started.')).toBe('The codex program could not be started.')
    expect(make('hu')('The codex program could not be started.')).toBe('[agents.codexLogin.failed] (The codex program could not be started.)')
    expect(make('hu')(undefined)).toBe('[agents.codexLogin.failed]')
    expect(make('en')('')).toBe('[agents.codexLogin.failed]')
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
