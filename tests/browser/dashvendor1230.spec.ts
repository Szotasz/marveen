// The dashboard's libraries come from web/vendor: with every other address refused, the terminal opens and draws, and
// the mobile-login QR code is drawn. Static web/ with mocked /api.
import { test, expect, type Page } from '@playwright/test'

async function open(page: Page, refuse: (url: URL) => boolean = () => false) {
  const errors: string[] = []
  const outside: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  // Playwright gives the last matching handler priority: the refusals are set last
  const json = (body: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  await page.route('**/api/**', (r) => r.fulfill(json({})))
  await page.route('**/api/auth/status', (r) => r.fulfill(json({ method: 'session', authenticated: true, user: 'owner', setup_required: false, login_available: true, owner_session: true, lang: 'hu' })))
  await page.route('**/api/onboarding/status', (r) => r.fulfill(json({ needsOnboarding: false })))
  await page.route('**/api/network-info', (r) => r.fulfill(json({ lan_ip: '192.0.2.7', port: 3420 })))
  await page.route('**/api/agents/*/pane/stream*', (r) => r.fulfill({ status: 200, contentType: 'text/event-stream', body: `data: ${JSON.stringify({ pane: 'hello from the pane' })}\n\n` }))
  await page.route((url) => url.hostname !== '127.0.0.1' || refuse(url), (r) => { outside.push(r.request().url()); return r.abort() })
  await page.addInitScript(() => {
    try { localStorage.setItem('marveen.lang', 'hu'); localStorage.setItem('marveen-dashboard-token', 'a'.repeat(64)) } catch { /* ignore */ }
  })
  await page.goto('/index.html')
  return { errors, outside }
}

test('the terminal opens and draws the pane, with nothing asked from another address', async ({ page }) => {
  const { errors, outside } = await open(page)
  await page.evaluate(() => (window as unknown as { openTerminalModal: (n: string) => void }).openTerminalModal('probe'))
  await expect(page.locator('#terminalOverlay')).toBeVisible()
  await expect(page.locator('#terminalContainer .xterm-rows')).toContainText('hello from the pane')
  // the stylesheet is there too: without it the hidden input of the terminal is drawn on the page
  await expect(page.locator('#terminalContainer .xterm-helper-textarea')).toHaveCSS('opacity', '0')
  expect(outside).toEqual([])
  expect(errors).toEqual([])
})

test('the mobile-login QR code is drawn', async ({ page }) => {
  const { errors, outside } = await open(page)
  await page.locator('#mobileLoginBtn').click()
  await expect(page.locator('#mobileLoginQr svg')).toBeVisible()
  expect(outside).toEqual([])
  expect(errors).toEqual([])
})

test('without the QR library the window says so in words', async ({ page }) => {
  const { errors } = await open(page, (url) => url.pathname.startsWith('/vendor/qrcode-generator'))
  await page.locator('#mobileLoginBtn').click()
  await expect(page.locator('#mobileLoginQr')).toHaveText('A QR-kód most nem jeleníthető meg. Töltsd újra az oldalt, és ha így sem jelenik meg, próbáld újra pár perc múlva.')
  expect(errors).toEqual([])
})
