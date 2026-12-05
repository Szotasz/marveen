// PWCONFIRMINLINE1205: the confirmation a password set needs when the reset code has nowhere to go (428 no_reset_path,
// PWRESETPATH1205) is the page's own dialog (confirmDialog), not the native window.confirm. The Bridge runs the
// dashboard in a webview, where nobody could measure that a native dialog shows. The helper is run here as the page
// runs it, with fetch and the dialog stubbed; the call sites and the texts are bound by reading the source.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..', '..')
const APP = readFileSync(join(ROOT, 'web', 'app.js'), 'utf-8')
const HU = readFileSync(join(ROOT, 'web', 'lang', 'hu.js'), 'utf-8')
const EN = readFileSync(join(ROOT, 'web', 'lang', 'en.js'), 'utf-8')
const CSS = readFileSync(join(ROOT, 'web', 'style.css'), 'utf-8')
const INDEX = readFileSync(join(ROOT, 'web', 'index.html'), 'utf-8')

function fnSource(name: string): string {
  const start = APP.indexOf(`async function ${name}(`)
  if (start < 0) throw new Error(`${name} not found in web/app.js`)
  const end = APP.indexOf('\n}\n', start)
  return APP.slice(start, end + 2)
}
const HELPER = fnSource('postPasswordWithResetPathConfirm')

interface Call { url: string; body: Record<string, unknown> }
interface DialogOpts { title: string; message: string; okLabel: string; content?: { textContent: string } }

function harness(answers: { status: number; body: Record<string, unknown> }[], confirmed: boolean) {
  const calls: Call[] = []
  const dialogs: DialogOpts[] = []
  let i = 0
  const fetch = async (url: string, init: { body: string }) => {
    calls.push({ url, body: JSON.parse(init.body) })
    const a = answers[Math.min(i++, answers.length - 1)]
    return { status: a.status, ok: a.status >= 200 && a.status < 300, json: async () => a.body }
  }
  const confirmDialog = async (o: DialogOpts) => { dialogs.push(o); return confirmed }
  const t = (k: string) => `T:${k}`
  const document = { createElement: () => ({ textContent: '' }) }
  const nativeConfirm = () => { throw new Error('window.confirm must not be called') }
  const window = { confirm: nativeConfirm }
  const fn = new Function('fetch', 'confirmDialog', 't', 'document', 'window', 'confirm', `${HELPER}\nreturn postPasswordWithResetPathConfirm`)(
    fetch, confirmDialog, t, document, window, nativeConfirm,
  ) as (url: string, payload: Record<string, unknown>) => Promise<{ cancelled?: boolean; r?: { status: number }; d?: Record<string, unknown> }>
  return { fn, calls, dialogs }
}

const NO_PATH = { status: 428, body: { error: 'Two people are paired with the bot; set the owner chat id.', code: 'no_reset_path', reason: 'several_private_chats' } }

describe('postPasswordWithResetPathConfirm asks on the page, not with window.confirm', () => {
  it('428 no_reset_path: the page dialog shows the server text and the question; confirm sends again with the flag', async () => {
    const h = harness([NO_PATH, { status: 201, body: { ok: true } }], true)
    const sent = await h.fn('/api/auth/users', { username: 'owner', password: 'pw-123456789' })
    expect(h.dialogs).toHaveLength(1)
    expect(h.dialogs[0].title).toBe('T:auth.reset_path.title')
    expect(h.dialogs[0].message).toBe(NO_PATH.body.error)
    expect(h.dialogs[0].content?.textContent).toBe('T:auth.reset_path.confirm')
    expect(h.dialogs[0].okLabel).toBe('T:auth.reset_path.set_anyway')
    expect(h.calls).toEqual([
      { url: '/api/auth/users', body: { username: 'owner', password: 'pw-123456789' } },
      { url: '/api/auth/users', body: { username: 'owner', password: 'pw-123456789', confirm_no_reset_path: true } },
    ])
    expect(sent.r?.status).toBe(201)
  })

  it('cancel: nothing more goes out, and the caller learns it was cancelled', async () => {
    const h = harness([NO_PATH], false)
    const sent = await h.fn('/api/auth/password', { current_password: 'a', new_password: 'b' })
    expect(sent).toEqual({ cancelled: true })
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].body).not.toHaveProperty('confirm_no_reset_path')
  })

  it('a 428 without the server text still asks, with the generic reason', async () => {
    const h = harness([{ status: 428, body: { code: 'no_reset_path' } }], false)
    await h.fn('/api/auth/users', { username: 'x', password: 'y' })
    expect(h.dialogs[0].message).toBe('T:auth.reset_path.missing')
  })

  it('any other answer (201, 400, a 428 with another code) is returned as is, with no dialog', async () => {
    for (const a of [{ status: 201, body: { ok: true } }, { status: 400, body: { error: 'weak' } }, { status: 428, body: { code: 'other' } }]) {
      const h = harness([a], true)
      const sent = await h.fn('/api/auth/users', { username: 'x', password: 'y' })
      expect(h.dialogs, String(a.status)).toHaveLength(0)
      expect(h.calls, String(a.status)).toHaveLength(1)
      expect(sent.r?.status).toBe(a.status)
    }
  })
})

describe('the three call sites (source)', () => {
  it('the helper has no native confirm left', () => {
    expect(HELPER).not.toMatch(/\bconfirm\s*\(/)
    expect(HELPER).toContain('await confirmDialog({')
  })

  it('exactly three places set a password through the helper: onboarding, the create form and the change form', () => {
    const sites = [...APP.matchAll(/await postPasswordWithResetPathConfirm\('([^']+)'/g)].map((m) => m[1])
    expect(sites.sort()).toEqual(['/api/auth/password', '/api/auth/users', '/api/auth/users'])
  })

  it('each call site says on cancel that the password was not set, and none of them calls the native confirm', () => {
    const idx = [...APP.matchAll(/await postPasswordWithResetPathConfirm\(/g)].map((m) => m.index!)
    for (const at of idx) {
      const after = APP.slice(at, APP.indexOf('\n', APP.indexOf('if (sent.cancelled)', at)))
      expect(after).toMatch(/if \(sent\.cancelled\) \{[^\n]*t\('auth\.reset_path\.cancelled'\)/)
      // the native confirm is gone from the lines around each site, too
      expect(APP.slice(at - 600, at + 600)).not.toMatch(/window\.confirm\(/)
    }
  })

  it('the dialog texts are there in Hungarian and in English', () => {
    for (const k of ['auth.reset_path.title', 'auth.reset_path.set_anyway', 'auth.reset_path.cancelled', 'auth.reset_path.confirm']) {
      expect(HU, k).toMatch(new RegExp(`'${k.replace(/\./g, '\\.')}':\\s*'[^']+'`))
      expect(EN, k).toMatch(new RegExp(`'${k.replace(/\./g, '\\.')}':\\s*'[^']+'`))
    }
  })

  // The onboarding call site runs under the wizard's overlay (z-index 10000), while a page dialog sits at the base
  // .modal-overlay level (1000): without this rule the dialog opens behind the wizard, unseen and unclickable. The
  // layout itself is measured by the browser probe; this binds the rule and its order against the wizard.
  it('a dialog opened while the onboarding wizard is up stacks above the wizard', () => {
    const wizard = CSS.match(/\.onboarding-overlay\s*\{\s*z-index:\s*(\d+);?\s*\}/)
    const above = CSS.match(/\.onboarding-overlay\.active\s*~\s*\.modal-overlay\s*\{\s*z-index:\s*(\d+);?\s*\}/)
    expect(wizard).not.toBeNull()
    expect(above).not.toBeNull()
    expect(Number(above![1])).toBeGreaterThan(Number(wizard![1]))
    // confirmDialog puts its overlay into <body> after the wizard, the order the sibling rule needs.
    const dlgAt = APP.indexOf('function confirmDialog(')
    expect(dlgAt).toBeGreaterThan(-1)
    expect(APP.slice(dlgAt, APP.indexOf('\n}\n', dlgAt))).toMatch(/document\.body\.appendChild\(overlay\)/)
    expect(INDEX).toMatch(/<body>\s*(<!--[^]*?-->\s*)?<div class="modal-overlay onboarding-overlay" id="onboardingOverlay"/)
  })
})
