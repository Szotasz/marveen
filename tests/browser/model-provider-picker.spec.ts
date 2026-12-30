// Kanban 22b87620: the agent card's two-row model picker. Static web/ with a stubbed API.
import { test, expect, type Page } from '@playwright/test'

const json = (body: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
const MODELS = {
  deepseek: [{ id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro' }], deepseekConfigured: true,
  minimax: [], openrouter: { tiers: [{ key: 'tier1', label: 'T1', autoId: 'openrouter-auto:tier1', auto: 'a/b', manual: [] }] },
  openrouterManual: [{ id: 'qwen/qwen3-coder', name: 'Qwen' }], openrouterConfigured: true,
  openrouterAccounts: [{ id: 'openrouter-fleet-key', label: 'OR free' }, { id: 'openrouter-paid-key-2', label: 'OR paid' }],
  customProviders: [{ id: 'acme', label: 'Acme' }],
}

async function open(page: Page, agent: Record<string, unknown>) {
  const puts: Record<string, unknown>[] = []
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/api/**', (r) => r.fulfill(json({})))
  await page.route('**/api/onboarding/status', (r) => r.fulfill(json({ needsOnboarding: false })))
  await page.route('**/api/auth/status', (r) => r.fulfill(json({ authenticated: true, method: 'token' })))
  await page.route('**/api/models/available', (r) => r.fulfill(json(MODELS)))
  await page.route('**/api/ollama/models', (r) => r.fulfill(json([{ name: 'qwen:7b', size: '4GB' }])))
  await page.route('**/api/claude-plans', (r) => r.fulfill(json([])))
  await page.route('**/api/profiles', (r) => r.fulfill(json([])))
  await page.route('**/api/agents/tesz', (r) => {
    if (r.request().method() === 'PUT') { puts.push(r.request().postDataJSON()); return r.fulfill(json({ ok: true })) }
    return r.fulfill(json({ name: 'tesz', displayName: 'Tesz', role: 'member', skills: [], claudeMd: '', soulMd: '', mcpJson: '', ...agent }))
  })
  await page.addInitScript(() => { try { localStorage.setItem('marveen.lang', 'hu'); localStorage.setItem('marveen-dashboard-token', 'a'.repeat(64)) } catch { /* ignore */ } })
  await page.goto('/index.html')
  await page.waitForLoadState('networkidle')
  await page.evaluate(() => (window as unknown as { openAgentDetail: (n: string) => Promise<void> }).openAgentDetail('tesz'))
  await page.locator('#agentTabNav [data-tab="settings"]').click()
  await page.waitForLoadState('networkidle')
  return { puts, errors }
}

const offered = (page: Page) => page.locator('#editAgentModel').evaluate((s) =>
  Array.from((s as HTMLSelectElement).options).filter((o) => !o.hidden).map((o) => o.value))

test('a Claude agent is offered only Claude models, and each provider only its own', async ({ page }) => {
  const { errors } = await open(page, { model: 'claude-sonnet-5-5' })
  const provider = page.locator('#editAgentProvider')
  await expect(provider).toHaveValue('claude')
  expect((await offered(page)).every((v) => v.startsWith('claude-'))).toBe(true)
  await provider.selectOption('deepseek')
  expect(await offered(page)).toEqual(['deepseek-v4-pro'])
  await provider.selectOption('openrouter:openrouter-paid-key-2')
  expect(await offered(page)).toEqual(['openrouter-auto:tier1', 'qwen/qwen3-coder'])
  await provider.selectOption('ollama')
  expect(await offered(page)).toEqual(['qwen:7b'])
  await provider.selectOption('custom:acme')
  await expect(page.locator('#editAgentModel')).toBeHidden()
  await expect(page.locator('#editAgentModelCustomModelId')).toBeVisible()
  await provider.selectOption('claude')
  await expect(page.locator('#editAgentModel')).toHaveValue('claude-sonnet-5-5')
  expect(errors, errors.join(' | ')).toEqual([])
})

test('the saved account is shown and the chosen account goes with the model on save', async ({ page }) => {
  const { puts } = await open(page, { model: 'qwen/qwen3-coder', openrouterAccount: 'openrouter-paid-key-2' })
  await expect(page.locator('#editAgentProvider')).toHaveValue('openrouter:openrouter-paid-key-2')
  await expect(page.locator('#editAgentModel')).toHaveValue('qwen/qwen3-coder')
  await page.locator('#editAgentProvider').selectOption('openrouter:openrouter-fleet-key')
  await page.locator('#saveModelBtn').click()
  await expect.poll(() => puts.length).toBe(1)
  expect(puts[0]).toEqual({ model: 'qwen/qwen3-coder', customProvider: null, openrouterAccount: 'openrouter-fleet-key' })
  await page.locator('#editAgentModelGroup').screenshot({ path: '/tmp/claude-1000/s/300419221227/scratchpad/model-picker.png' })
})
