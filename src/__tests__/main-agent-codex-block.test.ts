// The agent detail modal is shared: after a Codex agent's page, the main agent's Settings tab kept that agent's Codex
// block (model, effort, access, login), as only openAgentDetail set its visibility. Both open functions run here as
// shipped, out of web/app.js, over a small stand-in for the document: Codex agent, main agent, and back.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')

function fnSource(signature: string): string {
  const at = APP.indexOf(`\n${signature}`)
  if (at < 0) throw new Error(`${signature} not found in web/app.js`)
  return APP.slice(at + 1, APP.indexOf('\n}\n', at) + 2)
}

const SHIPPED = [
  'async function openMarveenDetail() {',
  'async function openAgentDetail(agentName) {',
  'function applyMarveenReadonlyMode(readOnly) {',
  'function codexLoginPath(name, sub = \'\') {',
  'function stopCodexLoginPoll() {',
  'function renderCodexLogin(st) {',
  'async function refreshCodexLogin(name, { announce = false } = {}) {',
  'function safeHref(raw, { relative = false } = {}) {',
].map(fnSource).join('\n')

type El = Record<string, any>
function el(): El {
  return {
    hidden: true, disabled: false, checked: false, value: '', textContent: '', innerHTML: '', className: '', href: '',
    style: {}, dataset: {}, options: [],
    setAttribute() {}, removeAttribute() {}, appendChild() {}, querySelectorAll: () => [],
  }
}

function page() {
  const els: Record<string, El> = {}
  const get = (id: string) => (els[id] ??= el())
  const requests: string[] = []
  const agents: Record<string, unknown> = {
    'codex-agent': { name: 'codex-agent', role: 'member', engine: 'codex', codexSandbox: 'relay' },
    'claude-agent': { name: 'claude-agent', role: 'member', engine: 'claude' },
  }
  const scope: Record<string, unknown> = {
    currentAgent: null, codexLoginPoll: null, codexModelsSeq: { editAgent: 0 }, codexModelLists: {}, agents: [],
    window: { _marveen: { name: 'Main', role: 'main', model: 'claude-opus-5-6' } },
    document: { getElementById: get, querySelector: () => el(), querySelectorAll: () => [], createElement: el },
    mainAgentId: () => 'main', escapeHtml: String, t: (k: string) => k,
    fetch: async (url: string, init?: { method: string }) => {
      requests.push(`${init?.method ?? 'GET'} ${url}`)
      const m = url.match(/^\/api\/agents\/([^/]+)(\/codex-login)?/)
      const body = m?.[2]
        ? { loggedIn: false, device: { status: 'pending', url: 'https://a.test/x', code: 'ABCD-12345' } }
        : m ? { ...(agents[m[1]] as object) } : {}
      return { ok: true, status: 200, json: async () => body }
    },
    loadOllamaModels: () => new Promise(() => {}),
  }
  // Every other helper of the page is a no-op; the globals of the language stay what they are.
  const env = new Proxy(scope, {
    has: (target, key) => typeof key === 'string' && (key in target || !(key in globalThis)),
    get: (target, key) => (key === Symbol.unscopables ? undefined : key in target ? target[key as string] : () => ''),
  })
  const api = new Function('env', `with (env) { ${SHIPPED}\nreturn { openAgentDetail } }`)(env) as {
    openAgentDetail(name: string): Promise<void>
  }
  const open = async (name: string) => { await api.openAgentDetail(name); await vi.advanceTimersByTimeAsync(0) }
  return { open, get, requests }
}

describe('the Codex block of the agent detail', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('shows for a Codex agent, is gone on the main agent after it, and is back on the Codex agent', async () => {
    const { open, get } = page()
    await open('codex-agent')
    expect(get('editAgentCodexGroup').hidden).toBe(false)
    await open('main')
    expect(get('editAgentCodexGroup').hidden).toBe(true)
    await open('codex-agent')
    expect(get('editAgentCodexGroup').hidden).toBe(false)
  })

  it('stays hidden on a Claude agent, also right after a Codex agent', async () => {
    const { open, get } = page()
    await open('claude-agent')
    expect(get('editAgentCodexGroup').hidden).toBe(true)
    await open('codex-agent')
    await open('claude-agent')
    expect(get('editAgentCodexGroup').hidden).toBe(true)
  })

  it('the main agent stops the sign-in wait and clears the one-time code; the Codex agent gets both back', async () => {
    const { open, get, requests } = page()
    await open('codex-agent')
    expect(get('codexLoginCode').textContent).toBe('ABCD-12345')
    expect(vi.getTimerCount()).toBe(1)

    await open('main')
    expect(vi.getTimerCount()).toBe(0)
    expect(get('codexLoginCode').textContent).toBe('')
    expect(get('codexLoginDevice').hidden).toBe(true)
    expect(get('codexLoginCancelBtn').hidden).toBe(true)
    const before = requests.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(requests.slice(before)).toEqual([])

    await open('codex-agent')
    expect(get('codexLoginCode').textContent).toBe('ABCD-12345')
    expect(vi.getTimerCount()).toBe(1)
  })
})
