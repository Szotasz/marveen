// CODEXLOGINCODEUX1214: the owner read an O of the Codex one-time code as a 0. In a real browser, on static web/ with a
// stubbed API: the code as it is shown, copied and selected, on both ways to it (the new agent wizard and an existing
// agent's editor), in Hungarian and English. The code is made up. SHOT_DIR keeps the screenshots.
import { test, expect, type Page } from '@playwright/test'

const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) })
const CODE = 'O0I1-B8QD0'
const ADDRESS = 'https://auth.example.test/codex/device'
const AGENT = {
  name: 'proba', displayName: 'Próba', description: 'Kitalált ügynök', engine: 'codex', codexSandbox: 'full-access',
  running: false, status: 'stopped', skills: [], claudeMd: '# Próba', soulMd: '# Próba', channels: [],
}

async function open(page: Page, lang: string, theme = 'light') {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  let pending = false
  await page.route('**/api/**', (r) => r.fulfill(json({})))
  await page.route('**/api/onboarding/status', (r) => r.fulfill(json({ needsOnboarding: false })))
  await page.route('**/api/auth/status', (r) => r.fulfill(json({ authenticated: true, method: 'session', owner_session: true, setup_required: false, login_available: false })))
  for (const list of ['profiles', 'claude-plans']) await page.route(`**/api/${list}`, (r) => r.fulfill(json([])))
  await page.route('**/api/agents', (r) => r.fulfill(json(r.request().method() === 'POST' ? { ok: true, name: 'proba' } : [AGENT])))
  await page.route('**/api/agents/proba', (r) => r.fulfill(json(AGENT)))
  await page.route('**/api/agents/proba/start', (r) => r.fulfill(json({ error: 'The Codex agent has no login yet: sign in' }, 400)))
  await page.route('**/api/agents/proba/codex-login', (r) => r.fulfill(json({ loggedIn: false, device: pending ? { status: 'pending', url: ADDRESS, code: CODE } : null, running: false })))
  await page.route('**/api/agents/proba/codex-login/device', (r) => {
    pending = r.request().method() === 'POST'
    return r.fulfill(json({ device: { status: 'pending', url: ADDRESS, code: CODE } }))
  })
  await page.addInitScript((l) => { try { localStorage.setItem('marveen.lang', l); localStorage.setItem('marveen-dashboard-token', 'a'.repeat(64)) } catch { /* ignore */ } }, lang)
  await page.goto('/index.html')
  await page.waitForFunction(() => typeof (window as unknown as { openAgentDetail?: unknown }).openAgentDetail === 'function')
  await page.waitForLoadState('networkidle')
  await page.evaluate((th) => document.documentElement.setAttribute('data-theme', th), theme)
  return errors
}

async function shot(page: Page, name: string) {
  if (!process.env.SHOT_DIR) return
  await page.locator('#codexLoginBox').scrollIntoViewIfNeeded()
  await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` })
  await page.locator('#codexLoginDevice').screenshot({ path: `${process.env.SHOT_DIR}/${name}-box.png` })
}

async function editor(page: Page) {
  await page.evaluate(async () => {
    const w = window as unknown as { openAgentDetail: (n: string) => Promise<void>, switchAgentTab: (t: string) => void }
    await w.openAgentDetail('proba')
    w.switchAgentTab('settings')
  })
}

const STEPS = {
  hu: { text: 'A böngésző nem nyílik meg magától.', hint: 'Az aláhúzott jelek számjegyek', copy: 'Másolás' },
  en: { text: 'The browser does not open by itself.', hint: 'The underlined characters are digits', copy: 'Copy' },
}

for (const lang of ['hu', 'en'] as const) {
  test(`${lang}: an existing agent's editor shows, copies and keeps the selection of the code`, async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const errors = await open(page, lang)
    await editor(page)
    await page.locator('#codexLoginDeviceBtn').click()
    const code = page.locator('#codexLoginCode')
    await expect(code).toHaveText(CODE)
    await expect(page.locator('#codexLoginDevice')).toContainText(STEPS[lang].text)
    await expect(page.locator('#codexLoginDevice')).toContainText(STEPS[lang].hint)
    await expect(page.locator('#codexLoginCopyBtn')).toHaveText(STEPS[lang].copy)
    // the digits, and only they, are underlined as rendered
    const marks = await code.locator('span').evaluateAll((els) => els.map((e) => [e.textContent, getComputedStyle(e).textDecorationLine]))
    expect(marks).toEqual([['O', 'none'], ['0', 'underline'], ['I', 'none'], ['1', 'underline'], ['-B', 'none'], ['8', 'underline'], ['QD', 'none'], ['0', 'underline']])
    await expect(page.locator('#codexLoginUrl')).toHaveAttribute('target', '_blank')
    await expect(page.locator('#codexLoginUrl')).toHaveAttribute('href', ADDRESS)
    await shot(page, `editor-${lang}`)
    await page.locator('#codexLoginCopyBtn').click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(CODE)
    // one click selects the whole code, and the next poll (3 s) leaves the selection
    await code.click()
    const sel = () => page.evaluate(() => String(getSelection()))
    expect(await sel()).toBe(CODE)
    await page.waitForResponse('**/api/agents/proba/codex-login')
    await page.waitForTimeout(200)
    expect(await sel()).toBe(CODE)
    expect(errors, errors.join(' | ')).toEqual([])
  })

  test(`${lang}: the new agent wizard ends at the same code`, async ({ page }) => {
    const errors = await open(page, lang)
    await page.evaluate(() => { location.hash = 'agents' })
    await page.locator('#addAgentBtn').click()
    await page.locator('#agentName').fill('proba')
    await page.locator('#agentDesc').fill('Kitalált ügynök a képhez')
    await page.locator('#agentEngine').selectOption('codex')
    await page.locator('#wizardNextBtn').click()
    await page.locator('#wizardCreateBtn').click()
    await expect(page.locator('#codexLoginDeviceBtn')).toBeInViewport()
    await page.locator('#codexLoginDeviceBtn').click()
    await expect(page.locator('#codexLoginCode')).toHaveText(CODE)
    await shot(page, `wizard-${lang}`)
    expect(errors, errors.join(' | ')).toEqual([])
  })
}

test('a click on the address opens a new tab, and the dashboard stays where it was', async ({ page, context }) => {
  await context.route('https://auth.example.test/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: 'ok' }))
  await open(page, 'hu')
  await editor(page)
  await page.locator('#codexLoginDeviceBtn').click()
  const [tab] = await Promise.all([context.waitForEvent('page'), page.locator('#codexLoginUrl').click()])
  await expect.poll(() => tab.url()).toBe(ADDRESS)
  await expect(page.locator('#codexLoginCode')).toHaveText(CODE)
})

test('a narrow phone screen: the code stays on one line and the box does not scroll sideways', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 })
  await open(page, 'hu', 'dark')
  await editor(page)
  await page.locator('#codexLoginDeviceBtn').click()
  await expect(page.locator('#codexLoginCode')).toHaveText(CODE)
  const m = await page.locator('#codexLoginDevice').evaluate((b) => {
    const code = document.getElementById('codexLoginCode')!
    return { over: b.scrollWidth - b.clientWidth, tops: new Set([...code.children].map((c) => Math.round(c.getBoundingClientRect().top))).size }
  })
  expect(m).toEqual({ over: 0, tops: 1 })
  await shot(page, 'phone-dark-hu')
})
