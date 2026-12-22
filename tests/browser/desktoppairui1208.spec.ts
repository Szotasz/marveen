// DESKTOPPAIRUI1208 browser verification of the Desktops section (Bombe's measurements, 2026-12-08): what the browser
// actually lays out, not the markup. The pair panel's hidden blocks must compute to display:none; a paired card's name
// keeps its width next to the badges; the card times read to the minute with a leading zero and do not wrap inside the
// date; withdrawing a pairing whose live session the server could not end says so. Static web/ with routed API answers,
// like the other specs here: a second dashboard on this host would take the process lock from the live one.
import { test, expect, type Page } from '@playwright/test'

test.use({ viewport: { width: 1440, height: 1000 }, timezoneId: 'Europe/Budapest' })

// 2026-12-08 07:37:43 in Budapest.
const SEEN = Date.UTC(2026, 11, 8, 6, 37, 43) / 1000
const NOW = Math.floor(Date.now() / 1000)

const card = (id: string, label: string, port: number, status: string, extra: Record<string, unknown> = {}) => ({
  id, label, allowedAgents: ['etelka-ai'], disabled: false, hasEndpoint: true, hasBearerKey: true, lease: null,
  createdAt: NOW - 86400, updatedAt: NOW - 3600,
  pairing: { listenPort: port, createdAt: NOW - 86400, lastSeenAt: SEEN, status },
  ...extra,
})
const THREE = [
  card('zoli-pc', 'Zoli PC', 18101, 'online', { lease: { agent: 'etelka-ai', createdAt: NOW - 600, expiresAt: SEEN + 3600 } }),
  card('iroda-laptop', 'Iroda laptop', 18102, 'offline'),
  card('regi-gep', 'Régi gép', 18103, 'orphaned'),
]

async function open(page: Page, desktops: unknown[], opts: { sessionsEnded?: number | null } = {}) {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const calls: string[] = []
  let list = desktops
  await page.route(/cdn\.jsdelivr\.net/, (r) => r.abort())
  await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
  await page.route('**/api/auth/status', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ login_available: false, authenticated: true }) }))
  await page.route('**/api/desktops', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ desktops: list }) }))
  await page.route('**/api/desktops/pair', (r) => {
    calls.push('pair')
    list = [card('teszt-pc', 'Teszt PC', 18104, 'offline')]
    return r.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ ok: true, bundle: 'FAKE-BUNDLE-NOT-REAL', restartAgents: [], replaced: false }) })
  })
  await page.route('**/api/desktops/*/pairing', (r) => {
    calls.push('unpair')
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ unpaired: true, sessionsEnded: opts.sessionsEnded ?? null, restartAgents: [] }) })
  })
  await page.addInitScript(() => { try { localStorage.setItem('marveen.lang', 'hu') } catch { /* ignore */ } })
  await page.goto('/index.html')
  await page.evaluate(() => (document.querySelector('.sb-link[data-page="vault"]') as HTMLElement | null)?.click())
  await page.waitForSelector('#desktopSection', { state: 'visible' })
  return { errors, calls }
}

const display = (page: Page, id: string) => page.evaluate((i) => getComputedStyle(document.getElementById(i)!).display, id)

test.describe('DESKTOPPAIRUI1208 -- the Desktops section as laid out', () => {
  test('L1: the pair panel shows the form, then only the result; hidden blocks compute to display:none', async ({ page }) => {
    const { errors, calls } = await open(page, [])
    await page.locator('#desktopPairBtn').click()
    await expect(page.locator('#desktopPairPanel')).toBeVisible()
    expect(await display(page, 'desktopPairForm')).toBe('grid')
    expect(await display(page, 'desktopPairResult')).toBe('none')
    await expect(page.locator('#desktopPairCopy')).toBeHidden()

    await page.locator('#desktopPairName').fill('Teszt PC')
    await page.locator('#desktopPairKey').fill('ssh-ed25519 AAAAFAKE marveen-remote:00000000-0000-4000-8000-000000000000')
    await page.locator('#desktopPairSubmit').click()
    await expect(page.locator('#desktopPairBundle')).toHaveValue('FAKE-BUNDLE-NOT-REAL')
    expect(await display(page, 'desktopPairForm')).toBe('none')
    expect(await display(page, 'desktopPairResult')).toBe('grid')
    await expect(page.locator('#desktopPairSubmit')).toBeHidden()
    // The copy button is a button, not a cell stretched to the height of the bundle and its notes.
    const copy = await page.locator('#desktopPairCopy').boundingBox()
    expect(copy!.height).toBeLessThan(60)
    expect(calls).toEqual(['pair'])
    expect(errors).toEqual([])
  })

  test('L2: a paired card with a stored key keeps its name readable next to the badges', async ({ page }) => {
    const { errors } = await open(page, THREE)
    await expect(page.locator('#desktopCards .ssh-card')).toHaveCount(3)
    const names = await page.$$eval('#desktopCards .ssh-card-name', (els) => els.map((e) => ({
      text: e.textContent, width: e.getBoundingClientRect().width, clipped: e.scrollWidth > e.clientWidth,
    })))
    for (const n of names) {
      expect(n.width, n.text!).toBeGreaterThan(40)
      expect(n.clipped, n.text!).toBe(false)
    }
    // Both badges of the first card are there: the stored key and its status.
    await expect(page.locator('#desktopCards .ssh-card').first().locator('.ssh-key-badge')).toHaveCount(2)
    expect(errors).toEqual([])
  })

  test('L4: card times read to the minute with a leading zero and the date does not wrap', async ({ page }) => {
    const { errors } = await open(page, THREE)
    const zoli = page.locator('#desktopCards .ssh-card').first()
    const text = await zoli.innerText()
    expect(text).toContain('utoljára látva: 2026. 12. 08. 07:37')
    expect(text).toContain('2026. 12. 08. 08:37')
    expect(text).not.toContain(':43')
    // The date and time stay on one line: their box is one line high.
    const h = await zoli.evaluate((c) => {
      const row = [...c.querySelectorAll('.ssh-card-row span')].find((s) => s.textContent!.includes('utoljára'))!
      const r = document.createRange()
      const node = row.firstChild!
      const at = node.textContent!.indexOf('2026')
      r.setStart(node, at); r.setEnd(node, node.textContent!.length)
      return { rects: new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size }
    })
    expect(h.rects).toBe(1)
    expect(errors).toEqual([])
  })

  test('L3: the confirm does not promise a cut, and a session the server could not end is named in the toast', async ({ page }) => {
    const { errors, calls } = await open(page, THREE, { sessionsEnded: null })
    await page.locator('.desktop-unpair-btn').first().click()
    const dialog = page.getByText('Az élő kapcsolatát a szerver bontja, ahol képes rá')
    await expect(dialog).toBeVisible()
    await expect(page.getByText('az élő kapcsolata megszakad')).toHaveCount(0)
    await page.getByRole('button', { name: 'Visszavonás', exact: true }).click()
    await expect(page.locator('.toast, #toast').first()).toContainText('az élő kapcsolat a saját megszakadásáig él')
    expect(calls).toEqual(['unpair'])
    expect(errors).toEqual([])
  })

  test('L3: when the server did end the session the toast is the plain one', async ({ page }) => {
    const { errors } = await open(page, THREE, { sessionsEnded: 1 })
    await page.locator('.desktop-unpair-btn').first().click()
    await page.getByRole('button', { name: 'Visszavonás', exact: true }).click()
    await expect(page.locator('.toast, #toast').first()).toHaveText('A gép párosítása visszavonva')
    expect(errors).toEqual([])
  })
})
