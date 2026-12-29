// ISSUE3756WEBLOGIN1222: the web-login form in a real browser. The eye shows only what was typed into the open form, a
// stored value never reaches the page, and every field asks the password managers to stay out. Static web/ with a mocked /api.
import { test, expect, type Page } from '@playwright/test'

const TYPED = 'typed-BROWSER-7Hq'
const ENTRY = {
  id: 'shop', origin: 'https://shop.example.com', username: 'owner', allowedAgents: ['alfa'], locked: false, lastResult: null, lastReason: null,
  hasExtra: true, extraLabel: 'Company', extraSelector: '#company', userSelector: null, passSelector: null, loginUrl: null, startUrl: null,
}

async function open(page: Page, lang: 'hu' | 'en') {
  const errors: string[] = []
  const saved: Array<Record<string, unknown>> = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
  await page.route('**/api/auth/status', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ method: 'session', authenticated: true, user: 'owner', setup_required: false, login_available: true }) }))
  await page.route('**/api/vault/web-logins**', (r) => {
    if (r.request().method() !== 'GET') saved.push(r.request().postDataJSON() as Record<string, unknown>)
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ logins: [ENTRY], agents: ['alfa'] }) })
  })
  await page.addInitScript((l) => {
    try { localStorage.setItem('marveen.lang', l); localStorage.setItem('marveen-dashboard-token', 'a'.repeat(64)) } catch { /* ignore */ }
  }, lang)
  await page.goto('/index.html')
  await page.evaluate((l) => { ;(window as unknown as { _lang: string })._lang = l }, lang)
  await page.evaluate(() => (window as unknown as { switchPage: (p: string) => void }).switchPage('vault'))
  await expect(page.locator('#webLoginNewBtn')).toBeVisible()
  // The list has loaded: an edit opened before that would find no entry.
  await expect(page.locator('#webLoginCards')).toContainText('shop.example.com')
  return { errors, saved }
}

for (const [input, inAdvanced] of [['webLoginPassInput', false], ['webLoginExtraValueInput', true]] as const) {
  test(`${input}: the eye comes with a typed value, shows and hides it, and a new form starts masked`, async ({ page }) => {
    const { errors } = await open(page, 'hu')
    await page.locator('#webLoginNewBtn').click()
    if (inAdvanced) await page.locator('#webLoginPanel .web-login-advanced > summary').click()
    const field = page.locator(`#${input}`), eye = page.locator(`#${input}Eye`)
    await expect(eye).toBeHidden()
    await field.fill(TYPED)
    await expect(eye).toBeVisible()
    await expect(field).toHaveAttribute('type', 'password')
    await eye.click()
    await expect(field).toHaveAttribute('type', 'text')
    await expect(eye).toHaveAttribute('aria-pressed', 'true')
    await field.press('End')
    await field.pressSequentially('x')
    await expect(field).toHaveAttribute('type', 'text')
    await eye.click()
    await expect(field).toHaveAttribute('type', 'password')
    await eye.click()
    // Emptied by hand: masked again, no button.
    await field.fill('')
    await expect(field).toHaveAttribute('type', 'password')
    await expect(eye).toBeHidden()
    // Closed while shown: nothing stays on the page, and the next form starts masked.
    await field.fill(TYPED)
    await eye.click()
    await page.locator('#webLoginPanelClose').click()
    expect(await page.evaluate((i) => { const e = document.getElementById(i) as HTMLInputElement; return [e.value, e.type] }, input)).toEqual(['', 'password'])
    await page.locator('#webLoginNewBtn').click()
    await expect(field).toHaveAttribute('type', 'password')
    await expect(eye).toBeHidden()
    expect(errors).toEqual([])
  })
}

test('editing a stored entry: no value and no eye until something is typed, and an untouched password is not sent', async ({ page }) => {
  const { errors, saved } = await open(page, 'en')
  await page.evaluate(() => (window as unknown as { openWebLoginForm: (id: string) => void }).openWebLoginForm('shop'))
  await expect(page.locator('#webLoginUserInput')).toHaveValue('owner')
  for (const id of ['webLoginPassInput', 'webLoginExtraValueInput']) {
    await expect(page.locator(`#${id}`)).toHaveValue('')
    await expect(page.locator(`#${id}Eye`)).toBeHidden()
  }
  await page.locator('#webLoginSaveBtn').click()
  await expect.poll(() => saved.length).toBe(1)
  expect(Object.keys(saved[0]!)).not.toContain('password')
  expect(Object.keys(saved[0]!)).not.toContain('extraValue')
  expect(errors).toEqual([])
})

for (const lang of ['hu', 'en'] as const) {
  for (const width of [360, 1280]) {
    test(`the form at ${width} px, ${lang}: the eye is inside its field and nothing sticks out`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await open(page, lang)
      await page.locator('#webLoginNewBtn').click()
      await page.locator('#webLoginPanel .web-login-advanced > summary').click()
      for (const id of ['webLoginPassInput', 'webLoginExtraValueInput']) {
        await page.locator(`#${id}`).fill(TYPED)
        const f = (await page.locator(`#${id}`).boundingBox())!, e = (await page.locator(`#${id}Eye`).boundingBox())!
        expect(e.x).toBeGreaterThanOrEqual(f.x)
        expect(e.x + e.width).toBeLessThanOrEqual(f.x + f.width + 0.5)
        expect(Math.abs((e.y + e.height / 2) - (f.y + f.height / 2))).toBeLessThan(2)
      }
      await page.locator('#webLoginPassInputEye').click()
      await expect(page.locator('#webLoginPassInputEye')).toHaveAttribute('aria-label', lang === 'hu' ? 'A beírt érték megmutatása' : 'Show the typed value')
      if (process.env.SHOT_DIR) await page.locator('#webLoginPanel').screenshot({ path: `${process.env.SHOT_DIR}/form-${lang}-${width}.png` })
    })
  }
}
