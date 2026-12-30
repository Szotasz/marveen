// BROWSERSPECS1229: the Settings page's Gromzo card as it is since the owner QR left it (GROMZOBRIDGEWIZARD1107 D5a, #2593):
// the link status and the agents, no code. Static web/ with mocked /api: the real mxd must never be asked.
import { test, expect, type Page } from '@playwright/test'

const AGENTS = [
  { slug: 'marveen', name: 'Marveen', main: true, gromzo: true, mainLaunch: 'running' },
  { slug: 'boni', name: 'Boni', gromzo: false },
]

async function open(page: Page, lang: 'hu' | 'en', status: Record<string, unknown>) {
  const errors: string[] = []
  const posts: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('request', (r) => { if (r.method() !== 'GET' && r.url().includes('/api/gromzo/')) posts.push(r.url()) })
  const json = (body: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  await page.route('**/api/**', (r) => r.fulfill(json({})))
  await page.route('**/api/settings', (r) => r.fulfill(json({ settings: [] })))
  await page.route('**/api/auth/status', (r) => r.fulfill(json({ method: 'session', authenticated: true, user: 'owner', setup_required: false, login_available: true, owner_session: true, lang })))
  await page.route('**/api/gromzo/status', (r) => r.fulfill(json(status)))
  await page.route('**/api/gromzo/agents', (r) => r.fulfill(json({ agents: AGENTS })))
  await page.clock.install()
  await page.addInitScript((l) => {
    try { localStorage.setItem('marveen.lang', l); localStorage.setItem('marveen-dashboard-token', 'a'.repeat(64)) } catch { /* ignore */ }
  }, lang)
  await page.goto('/index.html')
  await openCard(page)
  return { errors, posts }
}

/** Where the card stands and how it opens; if it moves, only this changes. Today: on Settings, folded. */
async function openCard(page: Page) {
  await page.evaluate(async () => {
    const w = window as unknown as { switchPage: (p: string) => void, loadSettings: () => Promise<void> }
    w.switchPage('settings')
    await w.loadSettings()
  })
  await expect(page.locator('#gromzoStatus')).toBeHidden()
  await page.locator('#gromzoCard > summary').click()
}

for (const [lang, linked, running, off] of [
  ['hu', /össze van kapcsolva/, 'Bekötve, fut', 'Kikapcsolva'],
  ['en', /is linked to the Gromzo account/, 'Connected, running', 'Off'],
] as const) {
  test(`the card (${lang}): the link status and the agents; it asks for no code`, async ({ page }) => {
    const { errors, posts } = await open(page, lang, { available: true, running: true, linked: true })
    await expect(page.locator('#gromzoStatus')).toHaveText(linked)
    await expect(page.locator('#gromzoOrgWarn')).toBeHidden()
    const rows = page.locator('#gromzoAgentList .gromzo-agent-row')
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0)).toContainText(running)
    await expect(rows.nth(1).locator('.gromzo-agent-state').first()).toHaveText(off)
    await expect(page.locator('#gromzoCard svg')).toHaveCount(0)
    expect(posts).toEqual([])
    expect(errors).toEqual([])
  })
}

test('a link that waits for the owner turns to linked by itself', async ({ page }) => {
  const status = { available: true, running: true, linked: false, linkPendingExpiresIn: 600 }
  const { errors } = await open(page, 'en', status)
  await expect(page.locator('#gromzoStatus')).toContainText('We sent a confirmation e-mail')
  status.linked = true
  await page.clock.runFor(15_000)
  await expect(page.locator('#gromzoStatus')).toHaveText(/is linked to the Gromzo account/)
  expect(errors).toEqual([])
})
