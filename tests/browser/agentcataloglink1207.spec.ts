// AGENTCATALOGLINK1207 browser verification of the Agent catalog connect box (static web/, API stubbed, like
// devkeymint1022.spec.ts). Two origins, because the clipboard rule differs:
//   - http://127.0.0.1:3999, a secure context (as localhost and the Bridge's 127.0.0.1 tunnel): the Paste button shows,
//     and a click reads the clipboard;
//   - LAN_ORIGIN (plain http on a LAN or Tailscale address, set by the caller, e.g. http://192.168.0.95:3999): not a
//     secure context, so no Paste button; pasting into the field still connects.
// Every run checks that the code never reaches an address (page URL or any request URL) and that a text which is not
// a link code goes nowhere (no request, not in the field, not on the page).
import { test, expect, type Page, type Request } from '@playwright/test'

const CODE_RAW = ' abcd efgh 2345 '
const CODE = 'ABCD-EFGH2345'
const NOT_CODE = 'my private note 42'
const LAN = process.env.LAN_ORIGIN || ''

async function open(page: Page, base: string, lang: 'hu' | 'en') {
  const errors: string[] = []
  const posts: string[] = []
  const urls: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  // the stubbed redeem answers 400 invalid_code on purpose; the browser logs that response, nothing else is expected
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 400/.test(m.text())) errors.push(m.text()) })
  page.on('request', (r: Request) => urls.push(r.url()))
  await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
  await page.route('**/api/settings', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ settings: [] }) }))
  await page.route('**/api/auth/status', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ method: 'token', authenticated: true, setup_required: false, login_available: false }) }))
  await page.route('**/api/agent-packages/credential', (r) => {
    if (r.request().method() === 'POST') {
      posts.push(r.request().postData() || '')
      return r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'invalid_code' }) })
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ configured: true, connected: false }) })
  })
  await page.addInitScript((l) => {
    try {
      localStorage.setItem('marveen.lang', l)
      localStorage.setItem('marveen-dashboard-token', 'a'.repeat(64))
    } catch { /* ignore */ }
  }, lang)
  await page.goto(`${base}/index.html`)
  await page.evaluate((l) => { ;(window as unknown as { _lang: string })._lang = l }, lang)
  await page.evaluate(() => { ;(window as unknown as { switchPage: (p: string) => void }).switchPage('agentCatalog') })
  // INSTALLER20-1229: the typed code is folded away behind the browser approval.
  await page.locator('.ac-typed summary').click()
  await page.locator('#agentCatalogCode').waitFor({ state: 'visible' })
  return { errors, posts, urls }
}

async function pasteEvent(page: Page, text: string) {
  await page.locator('#agentCatalogCode').evaluate((el, t) => {
    const dt = new DataTransfer()
    dt.setData('text/plain', t)
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }, text)
}

function noCodeInAddresses(page: Page, urls: string[]) {
  for (const u of [page.url(), ...urls]) {
    expect(u, u).not.toContain('EFGH')
    expect(u.toLowerCase(), u).not.toContain('efgh')
    expect(u, u).not.toContain('private')
  }
}

for (const lang of ['hu', 'en'] as const) {
  test(`secure context (127.0.0.1), ${lang}: link, Paste button, a code connects, other text goes nowhere`, async ({ page, context }) => {
    const base = 'http://127.0.0.1:3999'
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
    const { errors, posts, urls } = await open(page, base, lang)

    const link = page.locator('a.ac-get-code')
    await expect(link).toHaveAttribute('href', 'https://app.marveen.io/machines')
    await expect(link).toHaveAttribute('target', '_blank')
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    const paste = page.locator('.ac-connect-actions button', { hasText: lang === 'hu' ? 'Beillesztés' : 'Paste' })
    await expect(paste).toBeVisible()
    await page.screenshot({ path: `test-results/agentcataloglink1207-localhost-${lang}.png`, fullPage: false })

    // not a code: nothing is sent, the field stays empty, the text is nowhere on the page
    await page.evaluate((t) => navigator.clipboard.writeText(t), NOT_CODE)
    await paste.click()
    await expect(page.locator('.ac-msg')).toHaveText(lang === 'hu' ? /vágólapon nincs egyszer használatos kód/ : /does not hold a one-time code/)
    await expect(page.locator('#agentCatalogCode')).toHaveValue('')
    expect(await page.content()).not.toContain(NOT_CODE)
    expect(posts).toEqual([])

    // a code with blanks and lower case: canonical in the field, sent once in the body
    await page.evaluate((t) => navigator.clipboard.writeText(t), CODE_RAW)
    await paste.click()
    await expect.poll(() => posts.length).toBe(1)
    expect(JSON.parse(posts[0])).toEqual({ code: CODE })
    await expect(page.locator('#agentCatalogCode')).toHaveValue(CODE)
    await expect(page.locator('.ac-msg')).toHaveText(lang === 'hu' ? /nem érvényes vagy lejárt/ : /not valid or has expired/)
    await page.screenshot({ path: `test-results/agentcataloglink1207-localhost-${lang}-after.png`, fullPage: false })

    noCodeInAddresses(page, urls)
    expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([])
  })

  test(`plain http (LAN_ORIGIN), ${lang}: no Paste button, pasting into the field connects`, async ({ page }) => {
    test.skip(!LAN, 'LAN_ORIGIN not set')
    const { errors, posts, urls } = await open(page, LAN, lang)
    expect(await page.evaluate(() => window.isSecureContext)).toBe(false)
    await expect(page.locator('.ac-connect-actions button')).toHaveCount(1) // only Connect
    await expect(page.locator('a.ac-get-code')).toHaveAttribute('rel', 'noopener noreferrer')
    await page.screenshot({ path: `test-results/agentcataloglink1207-lan-${lang}.png`, fullPage: false })

    await pasteEvent(page, NOT_CODE)
    await expect(page.locator('#agentCatalogCode')).toHaveValue('')
    expect(await page.content()).not.toContain(NOT_CODE)
    expect(posts).toEqual([])

    await pasteEvent(page, CODE_RAW)
    await expect.poll(() => posts.length).toBe(1)
    expect(JSON.parse(posts[0])).toEqual({ code: CODE })
    await expect(page.locator('#agentCatalogCode')).toHaveValue(CODE)

    noCodeInAddresses(page, urls)
    expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([])
  })
}
