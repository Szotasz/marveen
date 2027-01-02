// BROWSERSPECS1229: the Settings page's Gromzo card as it is since the owner QR left it (GROMZOBRIDGEWIZARD1107 D5a, #2593):
// the link status and the agents, no code. Static web/ with mocked /api: the real mxd must never be asked.
import { test, expect, type Page } from '@playwright/test'

const AGENTS = [
  { slug: 'marveen', name: 'Marveen', main: true, gromzo: true, mainLaunch: 'running' },
  { slug: 'boni', name: 'Boni', gromzo: false },
]

async function open(page: Page, lang: 'hu' | 'en', status: Record<string, unknown>, agents: Array<Record<string, unknown>> = AGENTS, list: Record<string, unknown> = {}) {
  const errors: string[] = []
  const posts: string[] = []
  const lists: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('request', (r) => { if (r.method() !== 'GET' && r.url().includes('/api/gromzo/')) posts.push(r.url()) })
  const json = (body: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  await page.route('**/api/**', (r) => r.fulfill(json({})))
  await page.route('**/api/settings', (r) => r.fulfill(json({ settings: [] })))
  await page.route('**/api/auth/status', (r) => r.fulfill(json({ method: 'session', authenticated: true, user: 'owner', setup_required: false, login_available: true, owner_session: true, lang })))
  await page.route('**/api/gromzo/status', (r) => r.fulfill(json(status)))
  await page.route('**/api/gromzo/agents', (r) => { lists.push(r.request().method()); return r.fulfill(json({ agents, ...list })) })
  await page.clock.install()
  await page.addInitScript((l) => {
    try { localStorage.setItem('marveen.lang', l); localStorage.setItem('marveen-dashboard-token', 'a'.repeat(64)) } catch { /* ignore */ }
  }, lang)
  await page.goto('/index.html')
  await openCard(page)
  return { errors, posts, lists }
}

/** Where the card stands and how it opens; if it moves, only this changes. Today: on Settings, folded. */
async function openCard(page: Page) {
  await page.evaluate(async () => {
    const w = window as unknown as { switchPage: (p: string) => void, loadSettings: () => Promise<void> }
    w.switchPage('settings')
    await w.loadSettings()
  })
  await expect(page.locator('#gromzoStatus')).toBeHidden()
  await foldOrUnfold(page)
}

/** One click on the card's head, to the end: its "toggle" comes after the click, and the page starts its clock on it. */
async function foldOrUnfold(page: Page) {
  const done = page.evaluate(() => new Promise<void>((r) => document.querySelector('#gromzoCard')!.addEventListener('toggle', () => r(), { once: true })))
  await page.locator('#gromzoCard > summary').click()
  await done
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

for (const heldRename of [true, undefined]) {
  test(`a held main agent whose name is taken, ${heldRename ? 'and the service takes another name: the row asks for it' : 'with an older service: no name field'}`, async ({ page }) => {
    const row: Record<string, unknown> = { slug: 'marveen', name: 'Marveen', gromzoName: 'Marveen 2', main: true, gromzo: true, held: true, heldRename, mainLaunch: 'held' }
    const { errors } = await open(page, 'en', { available: true, running: true, linked: true }, [row])
    const sent: unknown[] = []
    await page.route('**/api/gromzo/agents/marveen/enable', async (r) => {
      const body = r.request().postDataJSON()
      sent.push(body)
      if (body.name !== 'Marveen 3') return r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'name_taken' }) })
      row.pendingUntil = (await page.evaluate(() => Date.now())) + 600_000
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'pending', expires_in: 600 }) })
    })
    const li = page.locator('#gromzoAgentList .gromzo-agent-row')
    const field = li.locator('input[data-gromzo-name]')
    const approveAgain = async () => {
      await li.locator('.btn-primary').click()
      await page.locator('.confirm-dialog-actions').getByRole('button', { name: 'Connect' }).click()
    }
    await expect(field).toHaveCount(0)
    await approveAgain()
    await expect.poll(() => sent).toEqual([{}])
    if (!heldRename) {
      await expect(li.locator('.gromzo-agent-state').first()).toContainText('Contact support with this code: name_taken')
      await expect(field).toHaveCount(0)
    } else {
      await expect(li.locator('.gromzo-agent-state').first()).toContainText('Enter another name below')
      await expect(field).toHaveValue('Marveen 2')
      await field.fill('Marveen 3')
      await approveAgain()
      await expect.poll(() => sent).toEqual([{}, { name: 'Marveen 3' }])
      await expect(li.locator('.gromzo-agent-state').first()).toContainText('Approve it on your phone')
      await expect(field).toHaveCount(0)
    }
    expect(errors).toEqual([])
  })
}

// The server's `mxd`: whether mxd says how the agents stand now. Only "ok" does.
const LINKED = { available: true, running: true, linked: true }
const ON = { slug: 'boni', name: 'Boni', gromzo: true, held: false }
const HELD = { ...ON, held: true }
const UNKNOWN = { hu: /^Az állapota most nem ismert: a chat-szolgáltatás éppen indul, vagy nem válaszol\. Magától frissül\./, en: /^Its state is not known right now: the chat service is starting, or it is not responding\. This updates by itself\./ }
const stateOf = (page: Page, n = 0) => page.locator('#gromzoAgentList .gromzo-agent-row').nth(n).locator('.gromzo-agent-state').first()
const approve = (page: Page) => page.locator('#gromzoAgentList button').filter({ hasText: 'Approve again' })

for (const lang of ['hu', 'en'] as const) {
  test(`mxd that does not answer (${lang}): a switched-on agent's state is not known, an off one is off; it corrects itself`, async ({ page }) => {
    const list: Record<string, unknown> = { mxd: 'silent' }
    const agents = [{ slug: 'marveen', name: 'Marveen', main: true, gromzo: true, mainLaunch: 'running' }, { ...ON }, { slug: 'zara', name: 'Zara', gromzo: false }]
    const { errors, posts, lists } = await open(page, lang, LINKED, agents, list)
    await expect(stateOf(page, 0)).toHaveText(UNKNOWN[lang])
    await expect(stateOf(page, 1)).toHaveText(UNKNOWN[lang])
    await expect(stateOf(page, 2)).toHaveText(lang === 'hu' ? 'Kikapcsolva' : 'Off')
    list.mxd = 'ok'
    const before = lists.length
    await page.clock.runFor(6_000)
    await expect(stateOf(page, 1)).toHaveText(lang === 'hu' ? 'Bekapcsolva' : 'On')
    await expect(stateOf(page, 0)).toHaveText(lang === 'hu' ? 'Bekötve, fut' : 'Connected, running')
    await page.clock.runFor(60_000)
    expect(lists.length, 'asked once, then no more').toBe(before + 1)
    expect(posts).toEqual([])
    expect(errors).toEqual([])
  })
}

test('mxd that is starting: a held agent is not "Held" yet and has no "Approve again"; then it runs, and "Held" never stood there', async ({ page }) => {
  const list: Record<string, unknown> = { mxd: 'starting' }
  const agents: Array<Record<string, unknown>> = [{ ...HELD }]
  const { errors } = await open(page, 'en', LINKED, agents, list)
  await page.evaluate(() => {
    const w = window as unknown as { seen: string[] }
    w.seen = []
    new MutationObserver(() => w.seen.push(document.querySelector('#gromzoAgentList')!.textContent || '')).observe(document.querySelector('#gromzoAgentList')!, { childList: true, subtree: true })
  })
  await expect(stateOf(page)).toHaveText(UNKNOWN.en)
  await expect(approve(page)).toHaveCount(0)
  await page.clock.runFor(6_000)
  list.mxd = 'ok'
  agents[0] = { ...ON }
  await page.clock.runFor(6_000)
  await expect(stateOf(page)).toHaveText('On')
  expect((await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).filter((x) => /Held:|Approve again/.test(x))).toEqual([])
  expect(errors).toEqual([])
})

test('a start that does not come to its end: the agent is "Held" again, with its button', async ({ page }) => {
  const list: Record<string, unknown> = { mxd: 'starting' }
  const { errors } = await open(page, 'en', LINKED, [{ ...HELD }], list)
  await expect(approve(page)).toHaveCount(0)
  list.mxd = 'retrying'
  await page.clock.runFor(6_000)
  await expect(approve(page)).toHaveCount(1)
  await expect(stateOf(page)).toContainText('Held: Gromzo did not accept it')
  expect(errors).toEqual([])
})

test('an older answer that comes late does not replace a newer one', async ({ page }) => {
  const { errors } = await open(page, 'en', LINKED, [{ ...ON }], { mxd: 'ok' })
  await expect(stateOf(page)).toHaveText('On')
  let release = () => {}
  const held = new Promise<void>((r) => { release = r })
  let n = 0
  await page.route('**/api/gromzo/agents', async (r) => {
    const first = ++n === 1
    if (first) await held
    await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ agents: [first ? HELD : { ...ON, gromzo: false }], mxd: 'ok' }) })
  })
  const load = () => page.evaluate(() => { void (window as unknown as { loadGromzoAgents: () => void }).loadGromzoAgents() })
  await load()
  await expect.poll(() => n).toBe(1)
  await load()
  await expect(stateOf(page)).toHaveText('Off')
  const late = page.waitForResponse('**/api/gromzo/agents')
  release()
  await (await late).finished()
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))))
  await expect(stateOf(page)).toHaveText('Off')
  expect(errors).toEqual([])
})

test('a reload takes the protection banner away until an answer: the page\'s own question, if it is first, puts it back', async ({ page }) => {
  const list: Record<string, unknown> = { mxd: 'silent', ratchetUnreadable: true }
  const { errors } = await open(page, 'en', LINKED, [{ ...ON }], list)
  const banner = page.locator('#gromzoAgentsRatchet')
  await expect(banner).toBeVisible()
  let release = () => {}
  const slow = new Promise<void>((r) => { release = r })
  let n = 0
  await page.route('**/api/gromzo/agents', async (r) => {
    if (++n === 1) await slow
    await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ agents: [ON], ...list }) })
  })
  await page.evaluate(() => { void (window as unknown as { loadGromzoAgents: () => void }).loadGromzoAgents() })
  await expect.poll(() => n).toBe(1)
  await expect(banner).toBeHidden()
  await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')) })
  await page.clock.runFor(6_000)
  await expect.poll(() => n).toBe(2)
  await expect(banner).toBeVisible()
  const late = page.waitForResponse('**/api/gromzo/agents')
  release()
  await (await late).finished()
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))))
  await expect(banner).toBeVisible()
  expect(errors).toEqual([])
})

test('the page asks again only while the card is in sight, and keeps the focus on a button', async ({ page }) => {
  const list: Record<string, unknown> = { mxd: 'starting' }
  const agents: Array<Record<string, unknown>> = [{ ...ON }]
  const { errors, lists } = await open(page, 'en', LINKED, agents, list)
  await expect(stateOf(page)).toHaveText(UNKNOWN.en)
  const off = page.locator('#gromzoAgentList .gromzo-agent-row button')
  await off.focus()
  agents[0] = { ...ON, name: 'Boni 2' }
  await page.clock.runFor(6_000)
  await expect(page.locator('#gromzoAgentList .gromzo-agent-row')).toContainText('Boni 2')
  await expect(off).toBeFocused()
  await foldOrUnfold(page)
  await expect(page.locator('#gromzoAgentList')).toBeHidden()
  const folded = lists.length
  await page.clock.runFor(60_000)
  expect(lists.length, 'folded: no question').toBe(folded)
  await foldOrUnfold(page)
  await expect(page.locator('#gromzoAgentList')).toBeVisible()
  await page.clock.runFor(6_000)
  await expect.poll(() => lists.length).toBeGreaterThan(folded)
  await page.evaluate(() => (window as unknown as { switchPage: (p: string) => void }).switchPage('kanban'))
  await expect(page.locator('#gromzoCard')).toBeHidden()
  const away = lists.length
  await page.clock.runFor(60_000)
  expect(lists.length, 'another page: no question').toBe(away)
  expect(errors).toEqual([])
})

test('an approval that is waited for: the list is read once a round, and then the row says that the agent is starting', async ({ page }) => {
  const list: Record<string, unknown> = { mxd: 'starting' }
  const agents: Array<Record<string, unknown>> = [{ ...HELD }]
  const { errors, lists } = await open(page, 'en', LINKED, agents, list)
  let answer = 'pending'
  await page.route('**/api/gromzo/agents/boni/consent', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: answer }) }))
  agents[0] = { ...HELD, pendingUntil: (await page.evaluate(() => Date.now())) + 600_000 }
  await page.clock.runFor(6_000)
  await expect(stateOf(page)).toContainText('Approve it on your phone')
  const before = lists.length
  for (let i = 1; i <= 3; i++) {
    await page.clock.runFor(6_000)
    await expect.poll(() => lists.length).toBe(before + i)
  }
  answer = 'added'
  agents[0] = { ...ON }
  await page.clock.runFor(6_000)
  await expect(stateOf(page)).toHaveText('Approved, starting the agent')
  list.mxd = 'ok'
  await page.clock.runFor(16_000)
  await expect(stateOf(page)).toHaveText('On')
  expect(errors).toEqual([])
})

test('after a switch-off the agent is "Off"; the main agent says its own state at once', async ({ page }) => {
  const agents: Array<Record<string, unknown>> = [{ slug: 'marveen', name: 'Marveen', main: true, gromzo: true, mainLaunch: 'running' }, { ...ON }]
  const { errors } = await open(page, 'en', LINKED, agents, { mxd: 'ok' })
  await page.route('**/api/gromzo/agents/*/disable', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'removed' }) }))
  const rows = page.locator('#gromzoAgentList .gromzo-agent-row')
  const dialog = page.locator('.confirm-dialog-actions')
  await rows.nth(1).getByRole('button').click()
  await expect(page.getByText('If the agent is running, it restarts for a few seconds.')).toBeVisible()
  agents[1] = { ...ON, gromzo: false }
  await dialog.getByRole('button').last().click()
  await expect(stateOf(page, 1)).toHaveText('Off')
  await rows.nth(0).getByRole('button').click()
  agents[0] = { slug: 'marveen', name: 'Marveen', main: true, gromzo: false, mainLaunch: 'restart_waiting' }
  await dialog.getByRole('button').last().click()
  await expect(stateOf(page, 0)).toHaveText('Switched off, waiting for the main conversation to restart')
  expect(errors).toEqual([])
})
