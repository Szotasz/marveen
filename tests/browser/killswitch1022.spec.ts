// KILLSWITCH1022 browser verification: the red button in the sidebar, the frozen
// banner, and the owner-only lift (a 403 from the server becomes a toast that
// points to the dashboard-password sign-in). Static web/ like the other specs
// here: a second dashboard on this host would take the process lock from the
// live one, so the API is answered by routes.
import { test, expect } from '@playwright/test'

type Freeze = { frozen: boolean; state: Record<string, unknown> | null }

async function open(page: import('@playwright/test').Page, lang: 'hu' | 'en', initial: Freeze) {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  let freeze: Freeze = initial
  const calls: Array<{ path: string; body: unknown }> = []
  await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
  await page.route('**/api/fleet/freeze', async (r) => {
    if (r.request().method() === 'POST') {
      const body = JSON.parse(r.request().postData() || '{}')
      calls.push({ path: 'freeze', body })
      freeze = { frozen: true, state: { mode: body.mode, reason: body.reason, by: 'session:owner', at: '2026-10-22T10:00:00.000Z' } }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, ...freeze }) })
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(freeze) })
  })
  await page.route('**/api/fleet/unfreeze', async (r) => {
    calls.push({ path: 'unfreeze', body: null })
    return r.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'x', code: 'owner_session_required' }) })
  })
  await page.addInitScript((l) => { try { localStorage.setItem('marveen.lang', l) } catch { /* ignore */ } }, lang)
  await page.goto('/index.html')
  return { errors, calls }
}

test.describe('KILLSWITCH1022 -- the red button', () => {
  test('not frozen: the button is there, the banner is not; pulling it freezes and shows the banner', async ({ page }) => {
    const { errors, calls } = await open(page, 'hu', { frozen: false, state: null })
    const btn = page.locator('#fleetFreezeBtn')
    await expect(btn).toBeVisible()
    await expect(page.locator('#fleetFreezeBanner')).toBeHidden()
    const dialog = page.getByRole('dialog')
    const freezeBtn = dialog.getByRole('button', { name: 'Fagyasztás', exact: true })
    // Backing out leaves the fleet alone, with a reason typed in too.
    for (const close of [() => page.keyboard.press('Escape'), () => dialog.getByRole('button', { name: 'Mégse' }).click()]) {
      await btn.click()
      await expect(dialog.getByRole('textbox')).toBeFocused()
      await expect(freezeBtn).toBeDisabled()
      await dialog.getByRole('textbox').fill('mégsem')
      await close()
      await expect(dialog).toHaveCount(0)
    }
    expect(calls).toEqual([])
    await btn.click()
    await dialog.getByRole('textbox').fill('furcsa levelek')
    await page.screenshot({ path: 'test-results/killswitch1022-dialog-hu.png', fullPage: false })
    await freezeBtn.click()
    await expect(page.locator('#fleetFreezeBanner')).toBeVisible()
    await expect(page.locator('#fleetFreezeBannerText')).toContainText('FAGYASZTVA')
    await expect(page.locator('#fleetFreezeBannerText')).toContainText('furcsa levelek')
    expect(calls[0]).toEqual({ path: 'freeze', body: { reason: 'furcsa levelek', mode: 'freeze' } })
    await page.screenshot({ path: 'test-results/killswitch1022-frozen-hu.png', fullPage: false })
    expect(errors).toEqual([])
  })

  for (const width of [390, 320]) {
    test(`on a ${width} px wide phone all three buttons are inside the dialog`, async ({ page }) => {
      await open(page, 'hu', { frozen: false, state: null })
      await page.locator('#fleetFreezeBtn').click()
      await page.setViewportSize({ width, height: 800 })
      const body = (await page.locator('.confirm-dialog').boundingBox())!
      for (const name of ['Mégse', 'Fagyasztás', 'Leállítás']) {
        const b = (await page.getByRole('dialog').getByRole('button', { name, exact: true }).boundingBox())!
        expect(b.x, name).toBeGreaterThanOrEqual(body.x)
        expect(b.x + b.width, name).toBeLessThanOrEqual(body.x + body.width)
      }
      await page.screenshot({ path: `test-results/killswitch1022-dialog-${width}.png` })
    })
  }

  test('frozen on load: the banner shows; a 403 on lift keeps it and says only the owner can lift it', async ({ page }) => {
    const { errors, calls } = await open(page, 'en', { frozen: true, state: { mode: 'stop', reason: 'runaway', by: 'token:iris', at: '2026-10-22T10:00:00.000Z' } })
    await expect(page.locator('#fleetFreezeBanner')).toBeVisible()
    await expect(page.locator('#fleetFreezeBannerText')).toContainText('STOPPED')
    await expect(page.locator('#fleetFreezeBtn')).toBeDisabled()
    await page.locator('#fleetUnfreezeBtn').click()
    await page.getByRole('dialog').getByRole('button', { name: 'Lift', exact: true }).click()
    await expect(page.locator('.toast, #toast').first()).toContainText('Only the owner can lift it')
    await expect(page.locator('#fleetFreezeBanner')).toBeVisible()
    expect(calls.map((c) => c.path)).toEqual(['unfreeze'])
    expect(errors).toEqual([])
  })
})
