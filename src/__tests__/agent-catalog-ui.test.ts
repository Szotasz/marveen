// MIOAGENTB4-1122: the dashboard's Agent catalog page (web/app.js), its pure parts run out of the real source.
// The error texts follow the #3051 pattern: every error code the agent-package routes and remote.ts can send has a
// text in both languages. The picture rule and the text-only rule are Samu's extras 1 and 2 on the plan review.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf-8')
const APP = read('../../web/app.js')
const BLOCK_START = '// ===================== MIOAGENTB4-1122: Agent catalog'
const BLOCK = APP.slice(APP.indexOf(BLOCK_START), APP.indexOf('function updateCustomModelIdRow(', APP.indexOf(BLOCK_START)))

function lang(code: 'en' | 'hu'): Record<string, string> {
  const ctx: { window: { _i18n?: Record<string, Record<string, string>> } } = { window: {} }
  vm.runInNewContext(read(`../../web/lang/${code}.js`), ctx)
  return ctx.window._i18n![code]
}

type Fns = {
  agentPkgErrorText: (d: unknown) => string
  agentPkgErrorStep: (d: unknown) => number
  agentPkgAvatarUrl: (raw: unknown, origin: unknown) => string | null
  agentPkgCardState: (pkg: Record<string, unknown>, view: Record<string, unknown>, installed: Record<string, unknown>) => Record<string, unknown>
  agentPkgFileRows: (pkg: Record<string, unknown>) => Array<[string, string]>
  AGENT_PKG_ERR_KEYS: Record<string, string>
  revealAgentCatalogNav: (fetchImpl: unknown, link: { hidden: boolean } | null) => Promise<void>
}
function load(dict: Record<string, string>): Fns {
  const t = (k: string, p?: Record<string, unknown>) => {
    const s = dict[k]
    if (s === undefined) return `MISSING:${k}`
    return s.replace(/\{(\w+)\}/g, (_m, n) => String(p?.[n] ?? ''))
  }
  const ctx: Record<string, unknown> = { t, ownerSessionText: (b: { code?: string } | null) => (b && b.code === 'owner_session_required' ? 'OWNER' : ''), URL }
  vm.runInNewContext(`${BLOCK}\nthis.f = { agentPkgErrorText, agentPkgErrorStep, agentPkgAvatarUrl, agentPkgCardState, agentPkgFileRows, AGENT_PKG_ERR_KEYS, revealAgentCatalogNav }`, ctx)
  return ctx.f as Fns
}

/** Every `error: '<code>'` the route and the network module can answer with. */
function serverCodes(): string[] {
  const src = read('../web/routes/agent-packages.ts') + read('../web/agent-package/remote.ts')
  return [...new Set([...src.matchAll(/error: '([a-z_]+)'/g)].map((m) => m[1]))]
}

describe('Agent catalog page: error texts (MIOAGENTB4-1122, the #3051 pattern)', () => {
  const en = load(lang('en'))
  const hu = load(lang('hu'))

  it('every error code the server can send has its own text in both languages', () => {
    const codes = serverCodes()
    expect(codes).toEqual(expect.arrayContaining(['unknown_kid', 'not_entitled', 'package_rejected', 'invalid_code', 'token_limit', 'install_failed']))
    for (const code of codes) {
      expect(en.AGENT_PKG_ERR_KEYS[code], code).toBeTruthy()
      for (const f of [en, hu]) {
        const text = f.agentPkgErrorText({ error: code })
        expect(text, code).not.toMatch(/^MISSING:/)
        expect(text, code).not.toBe(code)
      }
    }
  })

  it('an unknown code keeps the server text; the owner refusal goes through ownerSessionText', () => {
    expect(en.agentPkgErrorText({ error: 'model not launchable by the installed Claude Code CLI' })).toBe('model not launchable by the installed Claude Code CLI')
    expect(en.agentPkgErrorText({})).toBe(lang('en')['agentCatalog.err.generic'])
    expect(en.agentPkgErrorText({ error: 'forbidden', code: 'owner_session_required' })).toBe('OWNER')
  })

  it('the same code reads in the UI language', () => {
    expect(en.agentPkgErrorText({ error: 'unknown_kid' })).toMatch(/^Your Marveen cannot verify/)
    expect(hu.agentPkgErrorText({ error: 'unknown_kid' })).toMatch(/^Ezt az ügynököt a Marveened/)
  })

  it('a rejected code asks to check the typed code or get a new one, never to reload the page (MIOAGENTKODHIBA1203)', () => {
    expect(hu.agentPkgErrorText({ error: 'invalid_code' })).toBe('Ez a kód nem érvényes vagy lejárt. Ellenőrizd a beírt kódot, vagy kérj újat.')
    expect(en.agentPkgErrorText({ error: 'invalid_code' })).toBe('This code is not valid or has expired. Check the code you typed, or get a new one.')
    for (const f of [en, hu]) expect(f.agentPkgErrorText({ error: 'invalid_code' })).not.toMatch(/újratöltsd|Töltsd újra|[Rr]eload/)
    // the other branches keep their text
    expect(hu.agentPkgErrorText({ error: 'bad_request' })).toBe('A kérés hibás. Töltsd újra az oldalt.')
    expect(hu.agentPkgErrorText({ error: 'token_limit' })).toBe(lang('hu')['agentCatalog.err.token_limit'])
  })

  it('the failed install step comes from the code (a package_rejected splits by its verifier step)', () => {
    expect(en.agentPkgErrorStep({ error: 'not_entitled' })).toBe(1)
    expect(en.agentPkgErrorStep({ error: 'download_failed' })).toBe(1)
    expect(en.agentPkgErrorStep({ error: 'unknown_kid' })).toBe(2)
    expect(en.agentPkgErrorStep({ error: 'package_rejected', step: 1 })).toBe(2)
    expect(en.agentPkgErrorStep({ error: 'package_rejected', step: 5 })).toBe(3)
    expect(en.agentPkgErrorStep({ error: 'name_taken' })).toBe(4)
    expect(en.agentPkgErrorStep({ error: 'model not launchable' })).toBe(4)
  })
})

describe('the package picture: https from the publishing origin only (Samu, extra 1)', () => {
  const f = load(lang('en'))
  const O = 'https://packages.example'
  it.each([
    ['https://packages.example/a/b.png', 'https://packages.example/a/b.png'],
    ['http://packages.example/a.png', null],
    ['https://evil.example/a.png', null],
    ['https://packages.example.evil.example/a.png', null],
    ['javascript:alert(1)', null],
    ['data:image/png;base64,AAAA', null],
    ['//packages.example/a.png', null],
    ['not a url', null],
    [42, null],
  ])('%s -> %s', (raw, out) => {
    expect(f.agentPkgAvatarUrl(raw, O)).toBe(out)
  })
  it('https is required on its own, even if an origin were ever http', () => {
    expect(f.agentPkgAvatarUrl('http://packages.example/a.png', 'http://packages.example')).toBe(null)
  })
  it('no origin (the installer asleep): never a picture', () => {
    expect(f.agentPkgAvatarUrl('https://packages.example/a.png', null)).toBe(null)
    expect(f.agentPkgAvatarUrl('https://packages.example/a.png', '')).toBe(null)
  })
})

describe('the card state (plan 3.3)', () => {
  const f = load(lang('en'))
  const pkg = { slug: 'meeting-memo', version: '1.1.0', min_marveen_version: '1.50.0', kid: 'k1' }
  const view = (catalog: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ catalog, knownKids: ['k1'], marveenVersion: '1.51.2', ...over })
  const kind = (p: Record<string, unknown>, v: Record<string, unknown>, inst: Record<string, unknown> = {}) => f.agentPkgCardState(p, v, inst).kind

  it.each([
    ['full', { access: 'full', trial_pick: null }, 'install'],
    ['trial, no pick', { access: 'trial', trial_pick: null }, 'install'],
    ['trial, this pick', { access: 'trial', trial_pick: 'meeting-memo' }, 'install'],
    ['trial, another pick', { access: 'trial', trial_pick: 'video-cut' }, 'locked_trial'],
    ['free', { access: 'none', trial_pick: null }, 'locked_free'],
    ['an unknown access', { access: 'gold', trial_pick: null }, 'locked_free'],
  ])('%s -> %s', (_l, cat, want) => {
    expect(kind(pkg, view(cat))).toBe(want)
  })

  it('only the trial with no pick yet asks for the trial confirmation', () => {
    expect(f.agentPkgCardState(pkg, view({ access: 'trial', trial_pick: null }), {}).trialPick).toBe(true)
    expect(f.agentPkgCardState(pkg, view({ access: 'trial', trial_pick: 'meeting-memo' }), {}).trialPick).toBe(false)
    expect(f.agentPkgCardState(pkg, view({ access: 'full', trial_pick: null }), {}).trialPick).toBe(false)
  })

  it('a minimum above this Marveen, an unknown kid or no kid: locked before any download', () => {
    const full = { access: 'full', trial_pick: null }
    expect(kind({ ...pkg, min_marveen_version: '1.52.0' }, view(full))).toBe('locked_old')
    expect(kind({ ...pkg, kid: 'k2' }, view(full))).toBe('locked_old')
    expect(kind({ ...pkg, kid: undefined }, view(full))).toBe('locked_old')
    expect(kind(pkg, view(full, { knownKids: [] }))).toBe('locked_old')
  })

  it('installed wins over the account; a higher catalog version is an update', () => {
    const free = { access: 'none', trial_pick: null }
    expect(kind(pkg, view(free), { 'meeting-memo': { name: 'meeting-memo', version: '1.1.0', running: true } })).toBe('installed')
    expect(kind(pkg, view(free), { 'meeting-memo': { name: 'meeting-memo', version: '1.0.0', running: true } })).toBe('update')
  })
})

describe('the file list before the install (D3)', () => {
  const f = load(lang('en'))
  it('from files[] when the catalog gives it (D3/A): counted per skill', () => {
    const rows = f.agentPkgFileRows({ files: ['CLAUDE.md', 'SOUL.md', 'skills/a/SKILL.md', 'skills/a/references/x.md', 'skills/b/SKILL.md'], skills: ['a', 'b'] })
    expect(rows.map((r) => r[0])).toEqual(['PACKAGE.md', 'SOUL.md', 'skills/a/', 'skills/b/'])
    expect(rows[2][1]).toBe('2 files')
  })
  it('from skills[] otherwise (D3/B)', () => {
    expect(f.agentPkgFileRows({ skills: ['a', 7, 'b'] }).map((r) => r[0])).toEqual(['PACKAGE.md', 'SOUL.md', 'skills/a/', 'skills/b/'])
  })
})

describe('catalog fields reach the DOM as text only (plan 6.5, T4; Samu, extra 2)', () => {
  it('the page block writes no HTML: no innerHTML, no insertAdjacentHTML, no outerHTML', () => {
    expect(BLOCK.length).toBeGreaterThan(1000)
    expect(BLOCK).not.toMatch(/\.innerHTML\b|insertAdjacentHTML|\.outerHTML\b|document\.write/)
  })
  it('its one element builder sets textContent', () => {
    expect(BLOCK).toContain('if (text !== undefined && text !== null) e.textContent = String(text)')
  })
})

describe('no publishing origin: no menu item, no connect box (MIOAGENTB4-1122, Marveen 84855)', () => {
  const f = load(lang('en'))
  const reply = (status: number, body: unknown) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => body })
  const navAfter = async (fetchImpl: unknown) => { const link = { hidden: true }; await f.revealAgentCatalogNav(fetchImpl, link); return link.hidden }

  it('the menu item is hidden in the markup, and the boot code reveals it through the server answer', () => {
    const html = read('../../web/index.html')
    expect(html).toMatch(/<a href="#" class="sb-link" data-page="agentCatalog" id="sbAgentCatalog" hidden>/)
    expect(APP).toContain("revealAgentCatalogNav(fetch, document.getElementById('sbAgentCatalog'))")
  })

  it('an empty origin (configured false): the menu item stays hidden', async () => {
    expect(await navAfter(reply(200, { connected: false, configured: false }))).toBe(true)
    expect(await navAfter(reply(200, { connected: true, label: 'x', configured: false }))).toBe(true)
  })

  it('a set origin (configured true): the menu item shows', async () => {
    expect(await navAfter(reply(200, { connected: false, configured: true }))).toBe(false)
  })

  it('no answer to go by (an older backend, a refusal, a network error): hidden', async () => {
    expect(await navAfter(reply(200, { connected: false }))).toBe(true)
    expect(await navAfter(reply(403, { error: 'forbidden', configured: true }))).toBe(true)
    expect(await navAfter(async () => { throw new Error('offline') })).toBe(true)
  })

  type El = { tag: string; className: string; textContent: string; children: El[]; [k: string]: unknown }
  async function pageFor(cred: Record<string, unknown>): Promise<El> {
    const el = (tag: string): El => {
      const e: El = { tag, className: '', textContent: '', children: [] }
      e.append = (...c: El[]) => { e.children.push(...c) }
      e.replaceChildren = (...c: El[]) => { e.children = c }
      e.addEventListener = () => {}
      e.setAttribute = () => {}
      return e
    }
    const root = el('div')
    const dict = lang('en')
    const t = (k: string) => dict[k] ?? `MISSING:${k}`
    const ctx: Record<string, unknown> = {
      t, URL, ownerSessionText: () => '',
      document: { getElementById: (id: string) => (id === 'agentCatalogRoot' ? root : null), createElement: el },
      fetch: async () => ({}),
      readActionReply: async () => ({ ok: true, body: cred }),
    }
    vm.runInNewContext(`${BLOCK}\nthis.p = loadAgentCatalogPage()`, ctx)
    await ctx.p
    return root
  }
  const texts = (e: El): string[] => [e.textContent, ...e.children.flatMap(texts)]

  it('an empty origin: the page says not available, and no connect box is built', async () => {
    const root = await pageFor({ connected: false, configured: false })
    expect(texts(root)).toContain(lang('en')['agentCatalog.not_available'])
    expect(texts(root)).not.toContain(lang('en')['agentCatalog.connect.title'])
  })

  it('positive control: a set origin shows the connect box', async () => {
    const root = await pageFor({ connected: false, configured: true })
    expect(texts(root)).toContain(lang('en')['agentCatalog.connect.title'])
  })

  it('no text promises the machines page of marveen.io that does not exist yet', () => {
    for (const code of ['en', 'hu'] as const) {
      const d = lang(code)
      for (const k of ['agentCatalog.connect.desc', 'agentCatalog.err.invalid_code', 'agentCatalog.err.token_limit', 'agentCatalog.disconnect_confirm']) {
        expect(d[k], `${code} ${k}`).toBeTruthy()
        expect(d[k], `${code} ${k}`).not.toMatch(/Marveen-gépeim|My Marveen machines/)
      }
      expect(d['agentCatalog.not_available']).toBeTruthy()
    }
  })
})

// MIOAGENTGOMB1203 (screenshot round d05/d06 -> d92): on a trial account the first install is the trial pick; the
// other cards must lock right away, as a reload would show them, not keep an active Install button.
describe('a trial pick locks the other cards without a reload (MIOAGENTGOMB1203)', () => {
  type Node = {
    tag: string; className: string; textContent: string; children: Node[]; parentElement: Node | null
    dataset: Record<string, string>; disabled?: boolean; type?: string; listeners: Record<string, Array<() => unknown>>
    append: (...c: Node[]) => void
    replaceChildren: (...c: Node[]) => void
    addEventListener: (ev: string, fn: () => unknown) => void
    setAttribute: () => void
    classList: { add: (c: string) => void; remove: () => void }
    querySelectorAll: (sel: string) => Node[]
    querySelector: (sel: string) => Node | null
    closest: (sel: string) => Node | null
  }
  const hasClass = (n: Node, c: string) => n.className.split(/\s+/).includes(c)
  const walk = (n: Node): Node[] => [n, ...n.children.flatMap(walk)]
  const el = (tag: string): Node => {
    const n = { tag, className: '', textContent: '', children: [], parentElement: null, dataset: {}, listeners: {} } as unknown as Node
    const adopt = (cs: Node[]) => { for (const c of cs) c.parentElement = n }
    n.append = (...c) => { adopt(c); n.children.push(...c) }
    n.replaceChildren = (...c) => { adopt(c); n.children = c }
    n.addEventListener = (ev, fn) => { (n.listeners[ev] ||= []).push(fn) }
    n.setAttribute = () => {}
    n.classList = { add: (c) => { n.className = `${n.className} ${c}`.trim() }, remove: () => {} }
    n.querySelectorAll = (sel) => walk(n).slice(1).filter((x) => hasClass(x, sel.slice(1)))
    n.querySelector = (sel) => n.querySelectorAll(sel)[0] ?? null
    n.closest = (sel) => { let x: Node | null = n; while (x && !hasClass(x, sel.slice(1))) x = x.parentElement; return x }
    return n
  }
  const dict = lang('en')
  const t = (k: string, p?: Record<string, unknown>) => (dict[k] ?? `MISSING:${k}`).replace(/\{(\w+)\}/g, (_m, n) => String(p?.[n] ?? ''))
  const PKGS = ['memo-asszisztens', 'jegyzet-asszisztens', 'harmadik'].map((slug) => ({
    slug, title: slug, version: '1.0.0', min_marveen_version: '1.0.0', kid: 'k1', skills: [],
  }))

  async function installFirst(access: 'trial' | 'full') {
    const ctx: Record<string, unknown> = {
      t, URL, ownerSessionText: () => '',
      document: { createElement: el },
      // install-package answers the agent's name, then the start answers ok
      fetch: async (url: string) => ({ url }),
      readActionReply: async (res: { url: string }) => ({ ok: true, body: res.url.includes('install-package') ? { name: 'memo-asszisztens' } : {} }),
    }
    vm.runInNewContext(`${BLOCK}\nthis.api = { agentCatalogCard, agentCatalogConfirm, agentCatalogInstall }`, ctx)
    const api = ctx.api as {
      agentCatalogCard: (pkg: unknown, view: unknown, installed: unknown) => Node
      agentCatalogConfirm: (pkg: unknown, state: unknown, panel: Node) => void
      agentCatalogInstall: (pkg: unknown, panel: Node, btn: Node, name?: string) => Promise<void>
    }
    const view = { catalog: { access, trial_pick: null, packages: PKGS }, knownKids: ['k1'], marveenVersion: '9.9.9' }
    const list = el('div')
    for (const p of PKGS) list.append(api.agentCatalogCard(p, view, {}))
    const [first, second, third] = list.children
    // a confirm panel left open on the third card
    api.agentCatalogConfirm(PKGS[2], { kind: 'install', trialPick: access === 'trial' }, third.querySelector('.ac-panel-slot') as Node)
    expect((third.querySelector('.ac-panel-slot') as Node).children).toHaveLength(1)
    await api.agentCatalogInstall(PKGS[0], first.querySelector('.ac-panel-slot') as Node, el('button'))
    return { first, second, third }
  }
  const footText = (card: Node) => walk(card.querySelector('.ac-foot') as Node).map((n) => n.textContent).join(' ').trim()
  const hasInstallButton = (card: Node) => walk(card.querySelector('.ac-foot') as Node).some((n) => n.tag === 'button')

  it('trial account: after the install the other cards are locked_trial, name the pick, have no button', async () => {
    const { first, second, third } = await installFirst('trial')
    expect(footText(first)).toContain(dict['agentCatalog.installed_now'])
    for (const card of [second, third]) {
      expect(card.dataset.state).toBe('locked_trial')
      expect(footText(card)).toBe(t('agentCatalog.locked_trial', { pick: 'memo-asszisztens' }))
      expect(hasInstallButton(card)).toBe(false)
    }
    // the confirm panel that was open on the third card is closed
    expect((third.querySelector('.ac-panel-slot') as Node).children).toHaveLength(0)
  })

  it('full account: nothing is a trial pick, the other cards keep their Install button', async () => {
    const { second, third } = await installFirst('full')
    for (const card of [second, third]) {
      expect(card.dataset.state).toBe('install')
      expect(hasInstallButton(card)).toBe(true)
    }
  })
})
