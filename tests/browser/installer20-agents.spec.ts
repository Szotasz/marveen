// INSTALLER20-1229 browser verification: a channel can be skipped, and the wizard's last step offers ready agents, linked to
// marveen.io with an approval in the browser. Static web/ with a small stateful stub in place of the API; the server's
// side is measured in agent-package-link.test.ts and onboarding-setup-state.test.ts.
import { test, expect, type Page } from '@playwright/test'

interface Srv {
  channel: boolean; skipped: boolean; agents: 'pending' | 'done'; connected: boolean
  polls: string[]; starts: number; posts: string[]; startError?: { status: number; error: string }; noList?: boolean
  noSave?: boolean; req?: string; asked: number
}
const fresh = (over: Partial<Srv> = {}): Srv => ({ channel: false, skipped: false, agents: 'pending', connected: false, polls: [], starts: 0, posts: [], asked: 0, ...over })
const REQ = '11111111-2222-4333-8444-555555555555'
const CODES = ['7KQ2-M9XT', 'AAAA-2222', 'BBBB-3333', 'CCCC-4444', 'DDDD-5555', 'EEEE-6666']
const LIST = [
  { slug: 'meeting-memo', name: { hu: 'Meeting-memó asszisztens', en: 'Meeting Notes Assistant' }, summary: { hu: 'A meeting átiratából rövid összefoglalót készít, döntésekkel, felelősökkel és határidőkkel.', en: 'Turns your meeting transcript into a short summary with decisions, owners and deadlines.' }, image: null },
  { slug: 'video-studio', name: { hu: 'Videós asszisztens', en: 'Video Assistant' }, summary: { hu: '<img src=x onerror=window.__xss=1> A nyers felvételeidből kész videót vág.', en: '<img src=x onerror=window.__xss=1> Edits your raw footage.' }, image: null },
]
const CATALOG = { access: 'trial', trial_pick: null, packages: LIST.map((p) => ({ slug: p.slug, title: p.name.hu, description: p.summary.hu, version: '1.0.0', min_marveen_version: '1.0.0', kid: 'k1', skills: [], connectors: [], locked: false })) }

async function open(page: Page, srv: Srv, lang: 'hu' | 'en', theme = 'light') {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) })
  await page.route('**/api/**', (r) => r.fulfill(json({})))
  await page.route('https://app.marveen.io/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: 'approve' }))
  await page.route('**/api/agents', (r) => r.fulfill(json([])))
  await page.route('**/api/auth/status', (r) => r.fulfill(json({ authenticated: true, method: 'session', login_available: true, setup_required: false, owner_session: true })))
  await page.route('**/api/onboarding/status', (r) => r.fulfill(json({
    needsOnboarding: (!srv.channel && !srv.skipped) || srv.agents === 'pending', identityConfirmed: true, claudeAuthPresent: true, agentsRunning: true,
    channelConfigured: srv.channel, paired: srv.channel, channelProvider: 'telegram', channelSkipped: srv.skipped, agentsStep: srv.agents === 'pending',
  })))
  await page.route('**/api/onboarding/setup-state', (r) => {
    const b = JSON.parse(r.request().postData() || '{}')
    srv.posts.push(r.request().postData() || '')
    if (srv.noSave) return r.fulfill(json({ error: 'x' }, 500))
    if (typeof b.channelSkipped === 'boolean') srv.skipped = b.channelSkipped
    if (b.agents === 'done') srv.agents = 'done'
    return r.fulfill(json({ ok: true }))
  })
  await page.route('**/api/agent-packages/public', (r) => r.fulfill(srv.noList ? json({ error: 'download_failed' }, 502) : json({ packages: LIST })))
  await page.route('**/api/agent-packages/catalog', (r) => r.fulfill(json({ configured: true, origin: 'https://api.marveen.io', marveenVersion: '9.9.9', knownKids: ['k1'], catalog: CATALOG })))
  await page.route('**/api/agent-packages/credential', (r) => r.fulfill(json(srv.connected ? { configured: true, connected: true, label: 'Mac' } : { configured: true, connected: false })))
  await page.route('**/api/agent-packages/link', (r) => {
    if (r.request().method() === 'DELETE') { srv.posts.push('cancel'); return r.fulfill(json({ status: 'none' })) }
    if (srv.startError) return r.fulfill(json({ error: srv.startError.error }, srv.startError.status))
    return r.fulfill(json({ status: 'pending', requestId: REQ, userCode: CODES[srv.starts++], expiresAt: '2026-12-29T23:00:00.000Z' }))
  })
  await page.route('**/api/agent-packages/link/poll', (r) => {
    srv.asked++
    const status = srv.polls.shift() ?? 'pending'
    if (status === 'connected') srv.connected = true
    return r.fulfill(json(status === 'pending' ? { status, requestId: srv.req ?? REQ, userCode: CODES[srv.starts - 1] } : { status }))
  })
  await page.addInitScript(([l, th]) => {
    try { localStorage.setItem('marveen.lang', l); localStorage.setItem('theme', th) } catch { /* ignore */ }
    const real = window.setTimeout
    // the page asks every 3 s; the test need not wait for it
    window.setTimeout = ((f: TimerHandler, ms?: number, ...a: unknown[]) => real(f, ms === 3000 ? 60 : ms, ...a)) as typeof window.setTimeout
  }, [lang, theme] as const)
  await page.goto('/index.html')
  await page.locator('#onboardingOverlay.active').waitFor()
  await page.evaluate((th) => document.documentElement.setAttribute('data-theme', th), theme)
  return errors
}
const steps = (page: Page) => page.locator('#onboardingSteps .onboarding-step:not([hidden])')
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => {
  const m = document.querySelector('.onboarding-modal')!
  return m.scrollWidth <= m.clientWidth + 1 && document.documentElement.scrollWidth <= window.innerWidth
})).toBe(true)

for (const lang of ['hu', 'en'] as const) for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
  test(`skip the channel, pick an agent, approve, see its card (${lang}, ${width}, ${theme})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 860 })
    const srv = fresh()
    const errors = await open(page, srv, lang, theme)
    const shot = (n: string) => page.screenshot({ path: `test-results/inst20-${n}-${lang}-${width}-${theme}.png` })
    await expect(steps(page)).toHaveCount(6)
    await expect(page.locator('#onboardingBody .onb-list li').first()).toContainText('@BotFather')
    await noSideScroll(page)
    await shot('1-channel')
    await page.locator('#onbSkipChannelBtn').click()

    await expect(page.locator('.onb-agents .ac-card')).toHaveCount(2)
    expect(srv.posts).toEqual(['{"channelSkipped":true}'])
    await expect(steps(page)).toHaveCount(4)
    expect(await steps(page).locator('.onb-num').allTextContents()).toEqual(['1', '2', '3', '4'])
    await expect(page.locator('#onbFlowNote')).toBeHidden()
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined()
    await noSideScroll(page)
    await shot('2-list')

    await page.locator('.onb-agents .ac-card[data-slug="video-studio"] .btn-primary').click()
    await expect(page.locator('.ac-link-code')).toHaveText(CODES[0])
    const a = page.locator('.ac-link-open')
    await expect(a).toHaveAttribute('href', `https://app.marveen.io/machines/approve/${REQ}`)
    await expect(a).toHaveAttribute('target', '_blank')
    await expect(a).toHaveAttribute('rel', 'noopener noreferrer')
    await noSideScroll(page)
    await shot('3-code')
    srv.polls.push('expired')
    await expect(page.locator('.ac-link-code')).toHaveText(CODES[1]) // renewed by itself
    srv.polls.push('connected')
    await expect(page.locator('.onb-agents .ac-card[data-slug="video-studio"] .ac-panel-slot')).not.toBeEmpty()
    await expect(page.locator('.onb-agents .ac-card[data-slug="meeting-memo"] .ac-panel-slot')).toBeEmpty()
    await noSideScroll(page)
    await shot('4-connected')

    await page.locator('#onbAgentsFinish').click()
    await expect(page.locator('#onboardingOverlay')).toBeHidden()
    expect(srv.agents).toBe('done')
    await expect(page.locator('#setupResumeBanner')).toBeVisible()
    await shot('5-banner')
    await page.locator('#setupResumeGoBtn').click()
    await expect(page.locator('#onbBotToken')).toBeVisible()
    await expect(steps(page)).toHaveCount(5)
    expect(errors, errors.join(' | ')).toEqual([])
  })
}

test('denied, then the typed code is offered; cancel goes back to the list', async ({ page }) => {
  const srv = fresh({ channel: true, polls: ['denied'] })
  const errors = await open(page, srv, 'hu')
  await page.locator('.ac-card .btn-primary').first().click()
  await expect(page.locator('.onb-agents .ac-error')).toContainText('elutasítottad')
  await expect(page.locator('#agentCatalogCode')).toBeVisible()
  await page.getByRole('button', { name: 'Újra', exact: true }).click()
  await expect(page.locator('.ac-link-code')).toBeVisible()
  await page.getByRole('button', { name: 'Mégse' }).click()
  await expect(page.locator('.onb-agents .ac-card')).toHaveCount(2)
  expect(srv.posts).toContain('cancel')
  expect(errors).toEqual([])
})

test('another window renews the request: the new code and address come here too', async ({ page }) => {
  const srv = fresh({ channel: true })
  const errors = await open(page, srv, 'hu')
  await page.locator('.ac-card .btn-primary').first().click()
  await expect(page.locator('.ac-link-code')).toHaveText(CODES[0])
  srv.req = '66666666-7777-4888-9999-aaaaaaaaaaaa'
  srv.starts++
  await expect(page.locator('.ac-link-code')).toHaveText(CODES[1])
  await expect(page.locator('.ac-link-open')).toHaveAttribute('href', `https://app.marveen.io/machines/approve/${srv.req}`)
  await expect(page.locator('.onb-agents .ac-note')).toBeVisible()
  await page.getByRole('button', { name: 'Mégse' }).click()
  await expect(page.locator('.onb-agents .ac-card')).toHaveCount(2)
  expect(srv.starts).toBe(2) // this window started nothing on its own
  expect(errors).toEqual([])
})

test('only the code changes, the request stays the same: the new code comes here too', async ({ page }) => {
  const srv = fresh({ channel: true })
  const errors = await open(page, srv, 'hu')
  await page.locator('.ac-card .btn-primary').first().click()
  await expect(page.locator('.ac-link-code')).toHaveText(CODES[0])
  srv.starts++
  await expect(page.locator('.ac-link-code')).toHaveText(CODES[1])
  await expect(page.locator('.ac-link-open')).toHaveAttribute('href', `https://app.marveen.io/machines/approve/${REQ}`)
  expect(errors).toEqual([])
})

test('Finish while a link is waiting: the page stops asking', async ({ page }) => {
  const srv = fresh({ channel: true })
  const errors = await open(page, srv, 'hu')
  await page.locator('.ac-card .btn-primary').first().click()
  await expect(page.locator('.ac-link-code')).toHaveText(CODES[0])
  await page.locator('#onbAgentsFinish').click()
  await expect(page.locator('#onboardingOverlay')).toBeHidden()
  await page.waitForTimeout(200)
  const asked = srv.asked
  await page.waitForTimeout(500)
  expect(srv.asked).toBe(asked)
  expect(errors).toEqual([])
})

for (const noSave of [false, true]) {
  test(`the X while a link is waiting: once the wizard is closed the page stops asking (${noSave ? 'the save fails' : 'saved'})`, async ({ page }) => {
    const srv = fresh({ channel: true, noSave })
    const errors = await open(page, srv, 'hu')
    await page.locator('.ac-card .btn-primary').first().click()
    await expect(page.locator('.ac-link-code')).toHaveText(CODES[0])
    await page.locator('#onboardingClose').click()
    if (noSave) {
      await expect(page.locator('#onbMsg')).toHaveText('Hiba történt.')
      const before = srv.asked
      await expect.poll(() => srv.asked).toBeGreaterThan(before + 1) // still open: it goes on waiting
      await page.locator('#onboardingClose').click()
    }
    await expect(page.locator('#onboardingOverlay')).toBeHidden()
    await page.waitForTimeout(200) // a question already on its way may still arrive
    const asked = srv.asked
    await page.waitForTimeout(500) // eight rounds at the test's 60 ms
    expect(srv.asked).toBe(asked)
    expect(errors).toEqual([])
  })
}

for (const way of ['#onboardingClose', '#onbAgentsFinish']) {
  test(`a code waiting on the catalog page goes on while the wizard is opened and closed (${way})`, async ({ page }) => {
    const srv = fresh({ channel: true, noSave: true })
    const errors = await open(page, srv, 'hu')
    await expect(page.locator('.onb-agents .ac-card')).toHaveCount(2)
    await page.locator('#onboardingClose').click()
    await expect(page.locator('#onbMsg')).toHaveText('Hiba történt.')
    await page.locator('#onboardingClose').click()
    await expect(page.locator('#onboardingOverlay')).toBeHidden()
    await page.evaluate(() => (window as unknown as { switchPage: (p: string) => void }).switchPage('agentCatalog'))
    await page.locator('#agentCatalogPage .ac-panel > .btn-primary').click()
    await expect(page.locator('#agentCatalogPage .ac-link-code')).toHaveText(CODES[0])

    srv.noSave = false
    await page.locator('#setupResumeGoBtn').click()
    await expect(page.locator('.onb-agents .ac-card')).toHaveCount(2)
    await page.locator(way).click()
    await expect(page.locator('#onboardingOverlay')).toBeHidden()
    await page.waitForTimeout(200)
    const asked = srv.asked
    await expect.poll(() => srv.asked).toBeGreaterThan(asked + 1)
    await expect(page.locator('#agentCatalogPage .ac-link-code')).toHaveText(CODES[0])
    expect(errors).toEqual([])
  })
}

test('the X on the last step: a failed save says so and stays; the next press closes, with the way back shown', async ({ page }) => {
  const srv = fresh({ channel: true, noSave: true })
  const errors = await open(page, srv, 'hu')
  await expect(page.locator('.onb-agents .ac-card')).toHaveCount(2)
  await page.locator('#onboardingClose').click()
  await expect(page.locator('#onbMsg')).toHaveText('Hiba történt.')
  await expect(page.locator('#onboardingOverlay')).toBeVisible()
  await page.locator('#onboardingClose').click()
  await expect(page.locator('#onboardingOverlay')).toBeHidden()
  await expect(page.locator('#setupResumeBanner')).toBeVisible()
  expect(errors).toEqual([])
})

test('a marveen.io without the browser link and without the list: the typed code and going on both stay', async ({ page }) => {
  const srv = fresh({ channel: true, noList: true, startError: { status: 404, error: 'link_not_available' } })
  const errors = await open(page, srv, 'en')
  await page.getByRole('button', { name: 'Connect to marveen.io' }).click()
  await expect(page.locator('.onb-agents .ac-error')).toContainText('not available right now')
  await expect(page.locator('#agentCatalogCode')).toBeVisible()
  await page.locator('#onbAgentsFinish').click()
  await expect(page.locator('#onboardingOverlay')).toBeHidden()
  await expect(page.locator('#setupResumeBanner')).toBeHidden()
  expect(errors).toEqual([])
})

for (const way of ['#onboardingClose', '#onbAgentsFinish']) {
  test(`once saved, the wizard closes even if the status cannot be read, and the waiting ends (${way})`, async ({ page }) => {
    const srv = fresh({ channel: true })
    const errors = await open(page, srv, 'hu')
    await page.locator('.ac-card .btn-primary').first().click()
    await expect(page.locator('.ac-link-code')).toHaveText(CODES[0])
    await page.route('**/api/onboarding/status', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }))
    await page.locator(way).click()
    await expect(page.locator('#onboardingOverlay')).toBeHidden()
    expect(srv.agents).toBe('done')
    expect(await page.evaluate(() => document.body.style.overflow)).toBe('')
    await page.waitForTimeout(200) // a question already on its way may still arrive
    const asked = srv.asked
    await page.waitForTimeout(500)
    expect(srv.asked).toBe(asked)
    expect(errors).toEqual([])
  })

  test(`an agent installed in the wizard is on the Overview after the close, without a reload (${way})`, async ({ page }) => {
    const srv = fresh({ channel: true })
    const errors = await open(page, srv, 'hu')
    await expect(page.locator('.onb-agents .ac-card')).toHaveCount(2)
    await expect(page.locator('#overviewTeamGrid')).not.toContainText('Meeting-memó')
    const json = (body: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    await page.route('**/api/overview', (r) => r.fulfill(json({
      agents: { running: 2, total: 2 }, tasksToday: 0, tasksYesterday: 0, memories: { count: 0, categories: 0 }, skills: { count: 0, today: 0 }, activity: [],
    })))
    await page.route('**/api/team/graph', (r) => r.fulfill(json({
      mainAgentId: 'marveen', edges: [{ from: 'marveen', to: 'meeting-memo' }],
      nodes: [{ id: 'marveen', label: 'Marveen', role: 'main' }, { id: 'meeting-memo', label: 'Meeting-memó', role: 'member' }],
    })))
    await page.locator(way).click()
    await expect(page.locator('#onboardingOverlay')).toBeHidden()
    await expect(page.locator('#statAgents')).toHaveText('2')
    await expect(page.locator('#overviewTeamGrid')).toContainText('Meeting-memó')
    expect(errors).toEqual([])
  })
}
