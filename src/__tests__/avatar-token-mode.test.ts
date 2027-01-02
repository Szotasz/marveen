// AVATARTOKEN1203: in token mode (the dashboard opened with ?token=) the agents' and the owner's pictures, behind the
// login since AVATARSROUTE1203, come through fetch() (which carries the token as a Bearer header) and are shown from a
// blob: URL; with the session cookie the <img> keeps its plain src. The SHIPPED helper block of web/app.js runs here
// against a small fake environment: a fetch that records its calls, blob URLs that record their release, and a
// MutationObserver whose callback the test drives.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const start = APP.indexOf('function avatarNeedsLogin(')
const endMark = '}).observe(document.documentElement, { childList: true, subtree: true })'
const BLOCK = APP.slice(start, APP.indexOf(endMark, start) + endMark.length)

type Img = {
  src: string; attrs: Record<string, string>; errors: number; listeners: Record<string, (() => void)[]>
  getAttribute(k: string): string | null; removeAttribute(k: string): void
  matches(sel: string): boolean; querySelectorAll(sel: string): Img[]
  addEventListener(ev: string, fn: () => void): void; dispatchEvent(e: { type: string }): boolean
  nodeType: number
}
function img(attrs: Record<string, string> = {}): Img {
  const i: Img = {
    src: attrs.src ?? '', attrs: { ...attrs }, errors: 0, listeners: {}, nodeType: 1,
    getAttribute: (k) => (k in i.attrs ? i.attrs[k] : null),
    removeAttribute: (k) => { delete i.attrs[k] },
    matches: (sel) => sel === 'img[data-auth-src]' && 'data-auth-src' in i.attrs,
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => { (i.listeners[ev] ??= []).push(fn) },
    dispatchEvent: (e) => { if (e.type === 'error') { i.errors++; for (const f of i.listeners.error ?? []) f() } return true },
  }
  return i
}
const tick = () => new Promise((r) => setTimeout(r, 0))

function env(tokenMode: boolean, status: Record<string, number> = {}) {
  const fetches: string[] = []
  const revoked: string[] = []
  let n = 0
  let onMutation: ((m: { addedNodes: unknown[] }[]) => void) | null = null
  const fetchStub = async (url: string) => {
    fetches.push(url)
    const s = status[url.split('?')[0]] ?? 200
    return { ok: s === 200, status: s, blob: async () => ({}) }
  }
  const URLStub = { createObjectURL: () => `blob:x/${++n}`, revokeObjectURL: (u: string) => { revoked.push(u) } }
  class MO { constructor(cb: typeof onMutation) { onMutation = cb } observe() {} }
  const win = { __marveenTokenMode: () => tokenMode }
  const escapeHtml = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const api = new Function('window', 'fetch', 'URL', 'MutationObserver', 'document', 'Event', 'escapeHtml',
    `${BLOCK}\nreturn { avatarNeedsLogin, avatarSrcAttr, setAvatarSrc }`,
  )(win, fetchStub, URLStub, MO, { documentElement: {} }, class { type: string; constructor(t: string) { this.type = t } }, escapeHtml)
  const insert = (...nodes: unknown[]) => onMutation!([{ addedNodes: nodes }])
  return { ...api, fetches, revoked, insert }
}

const AGENT = '/api/agents/samu/avatar'
const OWNER = '/api/marveen/owner-avatar'
const MAIN = '/api/marveen/avatar'

describe('which pictures need the login', () => {
  it('the agents\' and the owner\'s, with or without the bust; not the main agent\'s', () => {
    const { avatarNeedsLogin } = env(true)
    expect(avatarNeedsLogin(AGENT)).toBe(true)
    expect(avatarNeedsLogin(AGENT + '?t=1')).toBe(true)
    expect(avatarNeedsLogin(OWNER)).toBe(true)
    expect(avatarNeedsLogin(MAIN)).toBe(false)
    expect(avatarNeedsLogin('/avatars/01_robot.png')).toBe(false)
    expect(avatarNeedsLogin('/api/agents/samu/avatarx')).toBe(false)
    // Only a same-origin path: an absolute or protocol-relative URL never goes through the token fetch.
    expect(avatarNeedsLogin('https://evil.example/api/agents/samu/avatar')).toBe(false)
    expect(avatarNeedsLogin('//evil.example/api/marveen/owner-avatar')).toBe(false)
  })
})

describe('session cookie (not token mode): unchanged', () => {
  it('templates keep a plain src, code sets the src, nothing is fetched', () => {
    const e = env(false)
    expect(e.avatarSrcAttr(AGENT + '?t=1')).toBe(`src="${AGENT}?t=1"`)
    const i = img()
    e.setAvatarSrc(i, OWNER)
    expect(i.src).toBe(OWNER)
    expect(e.fetches).toEqual([])
  })
})

describe('token mode', () => {
  it('a template img gets no src (no request without the login), then its picture from a blob: URL', async () => {
    const e = env(true)
    expect(e.avatarSrcAttr(AGENT)).toBe(`data-auth-src="${AGENT}"`)
    const i = img({ 'data-auth-src': AGENT })
    e.insert(i)
    await tick()
    expect(e.fetches).toEqual([AGENT])
    expect(i.src).toBe('blob:x/1')
    expect(i.getAttribute('data-auth-src')).toBeNull()
  })

  it('the token is never in the picture\'s URL: the fetch goes to the plain path (the shim adds the header)', async () => {
    const e = env(true)
    e.setAvatarSrc(img(), OWNER + '?t=5')
    await tick()
    expect(e.fetches).toEqual([OWNER + '?t=5'])
  })

  it('one fetch per URL: a redraw reuses the blob', async () => {
    const e = env(true)
    const a = img(); const b = img({ 'data-auth-src': AGENT })
    e.setAvatarSrc(a, AGENT)
    e.insert(b)
    await tick()
    expect(e.fetches).toEqual([AGENT])
    expect(b.src).toBe(a.src)
  })

  it('a new picture of the same path (new bust) is fetched, and the old blob is freed', async () => {
    const e = env(true)
    const a = img(); e.setAvatarSrc(a, AGENT + '?t=1'); await tick()
    const b = img(); e.setAvatarSrc(b, AGENT + '?t=2'); await tick()
    expect(e.fetches).toEqual([AGENT + '?t=1', AGENT + '?t=2'])
    expect(e.revoked).toEqual([a.src])
    expect(b.src).not.toBe(a.src)
  })

  it('a missing picture fires the img\'s own error handling (the initial / hiding), and no src is set', async () => {
    const e = env(true, { [AGENT]: 404 })
    const i = img()
    let removed = false
    i.addEventListener('error', () => { removed = true })
    e.setAvatarSrc(i, AGENT)
    await tick()
    expect(i.errors).toBe(1)
    expect(removed).toBe(true)
    expect(i.src).toBe('')
  })

  it('the URL is escaped in both attributes', () => {
    expect(env(true).avatarSrcAttr(AGENT + '?a=1&b="')).toBe(`data-auth-src="${AGENT}?a=1&amp;b=&quot;"`)
    expect(env(false).avatarSrcAttr(AGENT + '?a=1&b="')).toBe(`src="${AGENT}?a=1&amp;b=&quot;"`)
  })

  it('a failed fetch is not cached: the next draw of the same URL tries again and gets the picture', async () => {
    const status: Record<string, number> = { [AGENT]: 503 }
    const e = env(true, status)
    const a = img(); e.setAvatarSrc(a, AGENT); await tick()
    expect(a.errors).toBe(1)
    status[AGENT] = 200
    const b = img(); e.setAvatarSrc(b, AGENT); await tick()
    expect(e.fetches).toEqual([AGENT, AGENT])
    expect(b.src).toBe('blob:x/1')
  })

  it('the main agent\'s public picture keeps its plain src', () => {
    const e = env(true)
    expect(e.avatarSrcAttr(MAIN)).toBe(`src="${MAIN}"`)
    const i = img(); e.setAvatarSrc(i, MAIN)
    expect(i.src).toBe(MAIN)
    expect(e.fetches).toEqual([])
  })
})

describe('wiring in web/app.js', () => {
  it('the token shim tells the page whether it signs with the token', () => {
    expect(APP).toMatch(/window\.__marveenTokenMode = \(\) => \{\n\s+if \(sessionToken\) return true\n\s+try \{ return !!localStorage\.getItem\(TOKEN_KEY\) \} catch \{ return false \}\n\s+\}/)
  })

  it('no <img> loads a login-only picture by a plain src any more', () => {
    expect(APP).not.toMatch(/<img[^>]*\ssrc="\/api\/agents\//)
    expect(APP).not.toMatch(/<img[^>]*\ssrc="\$\{agent\.avatar\}/)
    expect(APP).not.toMatch(/\.src = '\/api\/marveen\/owner-avatar/)
    // Every site goes through the helpers: 1 in code (the board) and 11 in templates (agent card, detail, three detail
    // refreshes after a new picture, three schedule views and the week card, the team map, the chat).
    expect(APP).toMatch(/img\.addEventListener\('error', \(\) => img\.remove\(\)\)\n\s+setAvatarSrc\(img, url\)\n\s+spanEl\.appendChild\(img\)/)
    expect(APP.match(/<img[^`]*\$\{avatarSrcAttr\(/g)?.length).toBe(11)
    // No attribute left with a doubled opening quote by the rewrite (alt=""${...}" broke the team map's alt).
    expect(APP).not.toMatch(/=""\$\{/)
  })
})
