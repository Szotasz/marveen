// INVITELINKLIST1201: a sub-agent's Telegram invite link did not show on a phone. Two causes, both measured here.
// 1. Server: GET .../channels/telegram/invites took the bot name only from readAgentTelegramConfig(name).botUsername,
//    which is never set for a sub-agent, so the list came back without deepLink. Create (POST) asked Telegram with the
//    channel token. Both now share resolveTelegramBotName (a found name cached per agent + token hash for the life of
//    the process, a miss not cached). primeTelegramBotName (channel setup) fills the cache; peekTelegramBotName (the
//    polled agent summary) reads it without network and on a miss starts one background lookup. The list waits for an
//    uncached name at most INVITE_LIST_BOT_NAME_WAIT_MS (getMe has no timeout of its own); one lookup runs per agent +
//    token at a time. The call sites are pinned too: the setup's prime, the summary's "@name", the owner gate first.
// 2. Client: the only copy of the link was a navigator.clipboard.writeText after creating it, which does not exist on a
//    plain-http dashboard (no secure context), so it failed silently. Now copyTextToClipboard falls back to a textarea
//    + execCommand('copy'), and the list falls back to the link the POST answered (inviteLinksByToken). The list's own
//    copy button goes through the same helper, and its link text is escaped.
// Every channel directory is a temp folder; the token is made up; validateToken is a recorder (no network).
// The client functions are sliced out of web/app.js and run in node:vm with a small hand-made DOM (no jsdom here).
//
// Positive control hooks (default: the real sources): INVITE_TEST_AGENTS_MODULE points the server half at another
// copy of routes/agents.ts, INVITE_TEST_APP_JS / INVITE_TEST_STYLE_CSS point the client half at other files.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const h = vi.hoisted(() => ({
  root: '',
  calls: [] as string[],
  validation: { ok: true, botName: 'TesztMeghivoBot' } as { ok: boolean; botName?: string; error?: string },
  throws: false,
  // When set, validateToken answers with this promise (a getMe that hangs until the test releases it).
  pending: null as Promise<{ ok: boolean; botName?: string; error?: string }> | null,
  agents: [] as string[],
}))
h.root = mkdtempSync(join(tmpdir(), 'invite-link-list-'))
afterAll(() => { rmSync(h.root, { recursive: true, force: true }) })

vi.mock('../channel-provider.js', async (orig) => ({
  ...(await orig<typeof import('../channel-provider.js')>()),
  channelStateDir: (p: string, dir?: string) => (dir ? join(dir, '.claude', 'channels', p) : join(h.root, '__main__', p)),
  getProvider: () => ({
    validateToken: async (t: string) => {
      h.calls.push(t)
      if (h.throws) throw new Error('network down (test)')
      if (h.pending) return h.pending
      return h.validation
    },
  }),
  // setupAgentChannel's busy probe of a new token: a recorder, no network.
  checkTelegramTokenBusy: async () => ({ busy: false }),
}))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  agentDir: (n: string) => join(h.root, n),
  listAgentNames: () => [...h.agents],
  // setupAgentChannel's provider write (its own agentDir, inside the module): not under test here.
  writeAgentChannelProvider: () => {},
}))
// setupAgentChannel greets the new bot; the agent summary probes tmux. Neither may leave the test.
vi.mock('../web/telegram.js', async (orig) => ({
  ...(await orig<typeof import('../web/telegram.js')>()),
  sendWelcomeMessage: async () => {},
}))
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-process.js')>()),
  isAgentRunning: () => false,
  capturePane: () => null,
}))

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '../..')
const AGENTS_MODULE = process.env.INVITE_TEST_AGENTS_MODULE || '../web/routes/agents.js'
const APP_JS = process.env.INVITE_TEST_APP_JS || join(ROOT, 'web', 'app.js')
const STYLE_CSS = process.env.INVITE_TEST_STYLE_CSS || join(ROOT, 'web', 'style.css')

const agents = await import(/* @vite-ignore */ AGENTS_MODULE) as typeof import('../web/routes/agents.js')
const { tryHandleAgents } = agents
const { PROJECT_ROOT } = await import('../config.js')
// The owner-gate refusal is audited in the database: an in-memory one, nothing on disk.
const { initDatabase } = await import('../db.js')
initDatabase(':memory:')

// A made-up token in the Telegram shape (not a real bot).
const FAKE_TOKEN = ['7000002', ':AAF', 'inviteListFakeTokenNotReal000'].join('')
const LIVE = 'liveInviteToken0000001' // 22 chars like a real invite token

let n = 0
function agent(o: { env?: boolean; invites?: string[] } = {}): string {
  const name = `invlist${n++}`
  const d = join(h.root, name, '.claude', 'channels', 'telegram')
  mkdirSync(d, { recursive: true })
  if (o.env !== false) writeFileSync(join(d, '.env'), `TELEGRAM_BOT_TOKEN=${FAKE_TOKEN}\n`)
  writeFileSync(join(d, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['111'], groups: {}, pending: {} }))
  const now = Date.now()
  const invites = Object.fromEntries((o.invites ?? [LIVE]).map((t) => [t, { createdAt: now, expiresAt: now + 3_600_000, used: false }]))
  writeFileSync(join(d, 'invites.json'), JSON.stringify({ invites }))
  return name
}

async function hit(method: 'GET' | 'POST', name: string): Promise<{ status: number; body: any }> {
  const req = Readable.from(method === 'POST' ? [Buffer.from('{}')] : []) as unknown as http.IncomingMessage
  req.headers = {}
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  const path = `/api/agents/${name}/channels/telegram/invites`
  const handled = await tryHandleAgents({ req, res, path, method, url: new URL(`http://127.0.0.1:3420${path}`), auth: { kind: 'session' } } as any, join(PROJECT_ROOT, 'web'))
  expect(handled).toBe(true)
  return out
}
const link = (tok: string, bot = 'TesztMeghivoBot') => `https://t.me/${bot}?start=invite-${tok}`

beforeEach(() => {
  h.calls.length = 0
  h.validation = { ok: true, botName: 'TesztMeghivoBot' }
  h.throws = false
  h.pending = null
  h.agents = []
  ;(agents as any).clearInviteBotNameCache?.()
})

describe('server: the invite list of a sub-agent carries the deep link (INVITELINKLIST1201)', () => {
  it('GET: the live invite has https://t.me/<bot>?start=invite-<token>, the name asked with the channel token', async () => {
    const a = agent()
    const r = await hit('GET', a)
    expect(r.status).toBe(200)
    expect(r.body).toHaveLength(1)
    expect(r.body[0].token).toBe(LIVE)
    expect(r.body[0].deepLink).toBe(link(LIVE))
    expect(h.calls).toEqual([FAKE_TOKEN])
  })

  it('POST: the new invite answers with the same link shape, and the list then shows it too', async () => {
    const a = agent({ invites: [] })
    const p = await hit('POST', a)
    expect(p.status).toBe(200)
    expect(typeof p.body.token).toBe('string')
    expect(p.body.deepLink).toBe(link(p.body.token))
    const g = await hit('GET', a)
    expect(g.body.find((i: any) => i.token === p.body.token)?.deepLink).toBe(link(p.body.token))
  })

  it('a second GET does not ask Telegram again (the found name is cached)', async () => {
    const a = agent()
    await hit('GET', a)
    const again = await hit('GET', a)
    expect(again.body[0].deepLink).toBe(link(LIVE))
    expect(h.calls).toHaveLength(1)
  })

  it('validateToken not ok: no link, still 200, and the next call asks again (a miss is not cached)', async () => {
    h.validation = { ok: false, error: 'Unauthorized' }
    const a = agent()
    const r = await hit('GET', a)
    expect(r.status).toBe(200)
    expect(r.body[0].token).toBe(LIVE)
    expect(r.body[0].deepLink).toBeUndefined()
    await hit('GET', a)
    expect(h.calls).toHaveLength(2)
    // once Telegram answers, the link is there
    h.validation = { ok: true, botName: 'TesztMeghivoBot' }
    expect((await hit('GET', a)).body[0].deepLink).toBe(link(LIVE))
  })

  it('validateToken throws: GET and POST still 200 without a link, and the next call retries', async () => {
    h.throws = true
    const a = agent()
    const g = await hit('GET', a)
    expect(g.status).toBe(200)
    expect(g.body[0].deepLink).toBeUndefined()
    const p = await hit('POST', a)
    expect(p.status).toBe(200)
    expect(typeof p.body.token).toBe('string')
    expect(p.body.deepLink).toBeUndefined()
    expect(h.calls).toHaveLength(2)
  })

  it('no channel .env: Telegram is not asked, no link', async () => {
    const a = agent({ env: false })
    const r = await hit('GET', a)
    expect(r.status).toBe(200)
    expect(r.body[0].token).toBe(LIVE)
    expect(r.body[0].deepLink).toBeUndefined()
    expect(h.calls).toEqual([])
  })
})

describe('server: prime and peek of the bot name (INVITELINKLIST1201)', () => {
  const prime = (...a: [string, string, string | undefined]) => {
    const f = (agents as any).primeTelegramBotName
    expect(typeof f).toBe('function')
    return f(...a)
  }
  const peek = (name: string): string | undefined => {
    const f = (agents as any).peekTelegramBotName
    expect(typeof f).toBe('function')
    return f(name)
  }

  it('primeTelegramBotName -> peekTelegramBotName gives the name with no network call, and the GET link too', async () => {
    const a = agent()
    prime(a, FAKE_TOKEN, 'PrimeltBot')
    expect(peek(a)).toBe('PrimeltBot')
    expect((await hit('GET', a)).body[0].deepLink).toBe(link(LIVE, 'PrimeltBot'))
    expect(h.calls).toEqual([])
  })

  it('a prime for another token does not answer for the token in the .env (the key is agent + token)', async () => {
    const a = agent()
    prime(a, 'other:token', 'MasikBot')
    expect(peek(a)).toBeUndefined()
    await flush()
    expect(h.calls).toEqual([FAKE_TOKEN])
  })

  it('a prime without a name keeps nothing', async () => {
    const a = agent()
    prime(a, FAKE_TOKEN, undefined)
    expect(peek(a)).toBeUndefined()
    await flush()
    expect(h.calls).toHaveLength(1)
  })

  it('peek on a cache miss: undefined at once, ONE background validateToken, then the found name, no further call', async () => {
    const a = agent()
    expect(peek(a)).toBeUndefined()
    expect(peek(a)).toBeUndefined() // a second poll before the answer does not start a second lookup
    await flush()
    expect(h.calls).toEqual([FAKE_TOKEN])
    expect(peek(a)).toBe('TesztMeghivoBot')
    expect(peek(a)).toBe('TesztMeghivoBot')
    expect(h.calls).toHaveLength(1)
  })

  it('peek after a failed lookup: no retry inside 5 minutes, one retry after', async () => {
    h.validation = { ok: false, error: 'Unauthorized' }
    const a = agent()
    expect(peek(a)).toBeUndefined()
    await flush()
    expect(peek(a)).toBeUndefined()
    await flush()
    expect(h.calls).toHaveLength(1)
    const t0 = Date.now()
    const now = vi.spyOn(Date, 'now').mockReturnValue(t0 + 5 * 60 * 1000 + 1000)
    try {
      h.validation = { ok: true, botName: 'TesztMeghivoBot' }
      expect(peek(a)).toBeUndefined()
      await flush()
      expect(h.calls).toHaveLength(2)
      expect(peek(a)).toBe('TesztMeghivoBot')
    } finally {
      now.mockRestore()
    }
  })

  it('peek with no channel .env: undefined and no call', async () => {
    const a = agent({ env: false })
    expect(peek(a)).toBeUndefined()
    await flush()
    expect(h.calls).toEqual([])
  })
})

describe('server: a slow getMe does not hold the invite list (INVITELINKLIST1201, review)', () => {
  it('a lookup that never answers: the list answers at the bound, 200 without a link, and a second opening starts no second getMe', async () => {
    const wait = (agents as any).INVITE_LIST_BOT_NAME_WAIT_MS as number
    expect(typeof wait).toBe('number')
    expect(wait).toBeGreaterThan(0)
    expect(wait).toBeLessThanOrEqual(3000)
    let release!: (v: { ok: boolean; botName?: string }) => void
    h.pending = new Promise((r) => { release = r })
    const a = agent()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let done = false
      const first = hit('GET', a).then((r) => { done = true; return r })
      await vi.advanceTimersByTimeAsync(wait - 1)
      expect(done).toBe(false) // it does wait for the name a little ...
      await vi.advanceTimersByTimeAsync(1)
      const r = await first // ... but no longer than the bound
      expect(r.status).toBe(200)
      expect(r.body[0].token).toBe(LIVE)
      expect(r.body[0].deepLink).toBeUndefined()
      const second = hit('GET', a)
      await vi.advanceTimersByTimeAsync(wait)
      expect((await second).body[0].deepLink).toBeUndefined()
      expect(h.calls).toEqual([FAKE_TOKEN]) // the hanging lookup is shared, not repeated
    } finally {
      vi.useRealTimers()
    }
    // Telegram answers at last: the lookup that ran on filled the cache, the next list has the link at once.
    release({ ok: true, botName: 'TesztMeghivoBot' })
    await flush()
    expect((await hit('GET', a)).body[0].deepLink).toBe(link(LIVE))
    expect(h.calls).toEqual([FAKE_TOKEN])
  })

  it('the list still asks nothing for a caller that is not the owner (the lookup stays behind the owner gate)', async () => {
    const a = agent()
    const req = Readable.from([]) as unknown as http.IncomingMessage
    req.headers = {}
    const out = { status: 200 }
    const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end() {} }
    const path = `/api/agents/${a}/channels/telegram/invites`
    await tryHandleAgents({ req, res, path, method: 'GET', url: new URL(`http://127.0.0.1:3420${path}`), auth: { kind: 'token' } } as any, join(PROJECT_ROOT, 'web'))
    expect(out.status).toBe(403)
    expect(h.calls).toEqual([])
  })
})

describe('server: the call sites of the cached name (INVITELINKLIST1201, review)', () => {
  const peek = (name: string): string | undefined => (agents as any).peekTelegramBotName(name)

  it('setupAgentChannel keeps the name getMe gave: the tab and the list have it with no second getMe', async () => {
    const a = agent({ env: false })
    h.agents = [a]
    const r = await agents.setupAgentChannel(a, 'telegram', { botToken: FAKE_TOKEN })
    expect(r.status).toBe(200)
    expect(h.calls).toEqual([FAKE_TOKEN]) // the setup's own token check
    expect(peek(a)).toBe('TesztMeghivoBot')
    expect((await hit('GET', a)).body[0].deepLink).toBe(link(LIVE))
    await flush()
    expect(h.calls).toEqual([FAKE_TOKEN])
  })

  it('the agent summary of a sub-agent carries "@<name>" from the cache (the "@bot" placeholder of the channel tab)', async () => {
    const a = agent()
    h.agents = [a]
    ;(agents as any).primeTelegramBotName(a, FAKE_TOKEN, 'PrimeltBot')
    const row = agents.listAgentSummaries().find((s) => s.name === a)
    expect(row?.hasTelegram).toBe(true)
    expect(row?.telegramBotUsername).toBe('@PrimeltBot')
    expect(h.calls).toEqual([])
  })

  it('the agent summary on a cache miss: no name yet and no wait, one background getMe, then "@<name>"', async () => {
    const a = agent()
    h.agents = [a]
    expect(agents.listAgentSummaries().find((s) => s.name === a)?.telegramBotUsername).toBeUndefined()
    await flush()
    expect(h.calls).toEqual([FAKE_TOKEN])
    expect(agents.listAgentSummaries().find((s) => s.name === a)?.telegramBotUsername).toBe('@TesztMeghivoBot')
    expect(h.calls).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------------------------------------------
// Client: the invite functions of web/app.js in node:vm with a hand-made DOM.
const APP = readFileSync(APP_JS, 'utf-8')
function slice(from: string, to: string): string {
  const a = APP.indexOf(from)
  const b = APP.indexOf(to, a)
  if (a < 0 || b < 0) throw new Error(`slice not found: ${from} .. ${to}`)
  return APP.slice(a, b)
}
// From the link map (new code) or from refreshInvites (old code, which has no map and no copy helper) up to the
// revoke function: copyTextToClipboard, refreshInvites, generateInvite and the map line.
const INVITE_SRC = (() => {
  const end = 'async function revokeInviteToken('
  const start = APP.indexOf('const inviteLinksByToken') >= 0 ? 'const inviteLinksByToken' : 'async function refreshInvites('
  return slice(start, end)
})()
const SAFE_HREF_SRC = slice('function safeHref(', '\n}\n') + '\n}\n'

type El = {
  tag: string
  id?: string
  className: string
  innerHTML: string
  textContent: string
  value: string
  disabled: boolean
  style: Record<string, string>
  attrs: Record<string, string>
  children: El[]
  listeners: Record<string, Array<(e: any) => unknown>>
  setAttribute(k: string, v: string): void
  getAttribute(k: string): string | null
  appendChild(c: El): El
  removeChild(c: El): El
  addEventListener(ev: string, fn: (e: any) => unknown): void
  querySelector(sel: string): El | null
  focus(): void
  select(): void
  setSelectionRange(a: number, b: number): void
}
const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
function makeEl(tag: string, log: string[]): El {
  // The button a selector found, kept until innerHTML changes, so a test can click the one the code wired up.
  const found = new Map<string, El | null>()
  const el: El = {
    tag, className: '', innerHTML: '', textContent: '', value: '', disabled: false,
    style: { cssText: '' }, attrs: {}, children: [], listeners: {},
    setAttribute(k, v) { el.attrs[k] = v },
    getAttribute(k) { return el.attrs[k] ?? null },
    appendChild(c) { el.children.push(c); return c },
    removeChild(c) { el.children = el.children.filter((x) => x !== c); return c },
    addEventListener(ev, fn) { (el.listeners[ev] ||= []).push(fn) },
    // Only the two selectors the invite list uses: the first <button> carrying that attribute in innerHTML.
    querySelector(sel) {
      if (found.has(sel)) return found.get(sel) ?? null
      const m = /^button\[(data-[a-z]+)\]$/.exec(sel)
      if (!m) return null
      const b = new RegExp(`<button[^>]*\\s${m[1]}="([^"]*)"[^>]*>`).exec(el.innerHTML)
      const btn = b ? makeEl('button', log) : null
      if (btn && b) btn.attrs[m[1]] = unescape(b[1])
      found.set(sel, btn)
      return btn
    },
    focus() { log.push(`focus:${tag}`) },
    select() { log.push(`select:${tag}`) },
    setSelectionRange(a, b) { log.push(`range:${a}-${b}`) },
  }
  // As in a browser, assigning innerHTML replaces the element's children.
  let html = ''
  Object.defineProperty(el, 'innerHTML', {
    get: () => html,
    set: (v: string) => { html = v; el.children = []; found.clear() },
    enumerable: true,
  })
  return el
}

type Harness = {
  ctx: vm.Context
  log: string[]
  toasts: Array<[string, string | undefined]>
  listEl: El
  body: El
  clipboardWrites: string[]
  setFetch(fn: (url: string, init?: any) => Promise<any>): void
}
function harness(o: { secure: boolean; clipboard: boolean; execCommandResult?: boolean }): Harness {
  const log: string[] = []
  const toasts: Array<[string, string | undefined]> = []
  const clipboardWrites: string[] = []
  const listEl = makeEl('div', log)
  listEl.id = 'chInviteList'
  const btn = makeEl('button', log)
  btn.id = 'chGenerateInviteBtn'
  const body = makeEl('body', log)
  const document = {
    body,
    getElementById: (id: string) => (id === 'chInviteList' ? listEl : id === 'chGenerateInviteBtn' ? btn : null),
    createElement: (tag: string) => makeEl(tag, log),
    execCommand: (cmd: string) => { log.push(`execCommand:${cmd}`); return o.execCommandResult ?? true },
  }
  const navigator: Record<string, unknown> = {}
  if (o.clipboard) navigator.clipboard = { writeText: async (s: string) => { clipboardWrites.push(s) } }
  let fetchImpl: (url: string, init?: any) => Promise<any> = async () => ({ ok: false })
  const sandbox: Record<string, unknown> = {
    document,
    navigator,
    window: { isSecureContext: o.secure },
    currentAgent: { name: 'invlistAgent' },
    currentChannelProvider: 'telegram',
    channelApiBase: () => '/api/agents/invlistAgent/channels/telegram',
    t: (k: string) => k,
    escapeHtml: (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    showToast: (m: string, kind?: string) => { toasts.push([m, kind]) },
    revokeInviteToken: () => {},
    fetch: (url: string, init?: any) => fetchImpl(url, init),
    Map, Math, Date, Error, String, JSON,
  }
  const ctx = vm.createContext(sandbox)
  vm.runInContext(`${SAFE_HREF_SRC}\n${INVITE_SRC}`, ctx, { filename: 'app.js (invite slice)' })
  return { ctx, log, toasts, listEl, body, clipboardWrites, setFetch: (fn) => { fetchImpl = fn } }
}
const jsonRes = (data: unknown) => ({ ok: true, json: async () => data })
const flush = () => new Promise((r) => setTimeout(r, 0))

describe('client: copying works without a secure context (INVITELINKLIST1201)', () => {
  it('not secure, no navigator.clipboard: copyTextToClipboard takes the textarea + execCommand(copy) path and returns its true', async () => {
    const hs = harness({ secure: false, clipboard: false, execCommandResult: true })
    expect(typeof (hs.ctx as any).copyTextToClipboard).toBe('function')
    const ok = await (hs.ctx as any).copyTextToClipboard('https://t.me/X?start=invite-abc')
    expect(ok).toBe(true)
    expect(hs.log).toContain('execCommand:copy')
    expect(hs.log).toContain('select:textarea')
    expect(hs.body.children).toHaveLength(0) // the textarea is removed again
  })

  it('not secure and execCommand(copy) false: returns false (the caller shows copy_failed, no false success)', async () => {
    const hs = harness({ secure: false, clipboard: false, execCommandResult: false })
    expect(await (hs.ctx as any).copyTextToClipboard('x')).toBe(false)
  })

  it('secure context with a clipboard: the clipboard API is used, execCommand is not', async () => {
    const hs = harness({ secure: true, clipboard: true })
    expect(typeof (hs.ctx as any).copyTextToClipboard).toBe('function')
    expect(await (hs.ctx as any).copyTextToClipboard('https://t.me/X?start=invite-abc')).toBe(true)
    expect(hs.clipboardWrites).toEqual(['https://t.me/X?start=invite-abc'])
    expect(hs.log).not.toContain('execCommand:copy')
  })
})

describe('client: the list shows the link the create call answered (INVITELINKLIST1201)', () => {
  const TOK = 'clientInviteTok000001x'
  const LINK = `https://t.me/TesztMeghivoBot?start=invite-${TOK}`
  async function createThenList(): Promise<Harness> {
    const hs = harness({ secure: false, clipboard: false, execCommandResult: true })
    hs.setFetch(async (_url, init) => (init?.method === 'POST'
      ? jsonRes({ token: TOK, deepLink: LINK })
      // the list without deepLink, as the old server answered for a sub-agent
      : jsonRes([{ token: TOK, createdAt: Date.now(), expiresAt: Date.now() + 3_600_000, used: false }])))
    await (hs.ctx as any).generateInvite()
    await flush()
    await (hs.ctx as any).refreshInvites()
    return hs
  }

  it('a list item without deepLink, for a token the POST answered with a link: the link and the copy button (data-link) are rendered', async () => {
    const hs = await createThenList()
    expect(hs.listEl.children).toHaveLength(1)
    const html = hs.listEl.children[0].innerHTML
    expect(html).toContain(`href="${LINK}"`)
    expect(html).toContain(`data-link="${LINK}"`)
    expect(html).toContain('common.btn.copy_btn')
    expect(html).not.toContain('channel.invite.no_username')
  })

  it('the link element has the tg-invite-link class (it wraps on a phone)', async () => {
    const hs = await createThenList()
    expect(hs.listEl.children[0].innerHTML).toMatch(/<a [^>]*class="[^"]*\btg-invite-link\b[^"]*"/)
  })

  it('without a secure context, creating the invite still copies it (execCommand) and says so', async () => {
    const hs = await createThenList()
    expect(hs.log).toContain('execCommand:copy')
    expect(hs.toasts).toContainEqual(['channel.toast.invite_copied', 'success'])
  })
})

describe('client: the listed invite row (INVITELINKLIST1201, review)', () => {
  const TOK = 'listedInviteTok00001xy'
  async function listed(deepLink: string, o: { secure: boolean; clipboard: boolean } = { secure: false, clipboard: false }): Promise<Harness> {
    const hs = harness({ ...o, execCommandResult: true })
    hs.setFetch(async () => jsonRes([{ token: TOK, deepLink, createdAt: Date.now(), expiresAt: Date.now() + 3_600_000, used: false }]))
    await (hs.ctx as any).refreshInvites()
    expect(hs.listEl.children).toHaveLength(1)
    return hs
  }
  async function clickCopy(hs: Harness): Promise<void> {
    const btn = hs.listEl.children[0].querySelector('button[data-link]')
    expect(btn).not.toBeNull()
    expect(btn!.listeners.click ?? []).toHaveLength(1)
    for (const fn of btn!.listeners.click) await fn({ currentTarget: btn })
  }

  it('the copy button of a listed invite copies through copyTextToClipboard: no secure context, still copied', async () => {
    const LINK = `https://t.me/TesztMeghivoBot?start=invite-${TOK}`
    const hs = await listed(LINK)
    await clickCopy(hs)
    expect(hs.log).toContain('execCommand:copy')
    expect(hs.toasts).toEqual([['common.toast.copied', 'success']])
  })

  it('the copy button with a usable clipboard API: it writes the link there', async () => {
    const LINK = `https://t.me/TesztMeghivoBot?start=invite-${TOK}`
    const hs = await listed(LINK, { secure: true, clipboard: true })
    await clickCopy(hs)
    expect(hs.clipboardWrites).toEqual([LINK])
    expect(hs.toasts).toEqual([['common.toast.copied', 'success']])
  })

  it('the link text is escaped: markup in a link stays text', async () => {
    const LINK = `https://t.me/TesztMeghivoBot?start=invite-${TOK}&x=<img src=x onerror=alert(1)>`
    const hs = await listed(LINK)
    const html = hs.listEl.children[0].innerHTML
    expect(html).not.toContain('<img')
    expect(html).toContain('>https://t.me/TesztMeghivoBot?start=invite-listedInviteTok00001xy&amp;x=&lt;img src=x onerror=alert(1)&gt;</a>')
  })
})

describe('style: the invite row wraps the long link (INVITELINKLIST1201)', () => {
  const css = readFileSync(STYLE_CSS, 'utf-8')
  const rule = (sel: string) => {
    const m = new RegExp(`\\n\\${sel}\\s*\\{([^}]*)\\}`).exec(css)
    return m ? m[1] : ''
  }
  it('.tg-invite-link has overflow-wrap: anywhere', () => {
    expect(rule('.tg-invite-link')).toMatch(/overflow-wrap:\s*anywhere/)
  })
  it('.tg-invite-meta has min-width: 0', () => {
    expect(rule('.tg-invite-meta')).toMatch(/min-width:\s*0/)
  })
})
