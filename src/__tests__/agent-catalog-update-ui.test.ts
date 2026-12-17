// MIOPKGUPDBTN1217: the package update from the Agent catalog card (web/app.js), run out of the real source.
// The decisions the dialog sends are cross-checked against the server's own checkDecisions, so the two cannot drift;
// the dialog itself runs on a fake DOM, the way agent-catalog-ui.test.ts drives the install.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { checkDecisions, type ChangeItem, type ChangeList, type SkillFolder } from '../web/agent-package/update.js'

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf-8')
const APP = read('../../web/app.js')
const BLOCK_START = '// ===================== MIOAGENTB4-1122: Agent catalog'
const BLOCK = APP.slice(APP.indexOf(BLOCK_START), APP.indexOf('function updateCustomModelIdRow(', APP.indexOf(BLOCK_START)))

function lang(code: 'en' | 'hu'): Record<string, string> {
  const ctx: { window: { _i18n?: Record<string, Record<string, string>> } } = { window: {} }
  vm.runInNewContext(read(`../../web/lang/${code}.js`), ctx)
  return ctx.window._i18n![code]
}
const EN = lang('en')
const HU = lang('hu')
const tFor = (dict: Record<string, string>) => (k: string, p?: Record<string, unknown>) =>
  (dict[k] ?? `MISSING:${k}`).replace(/\{(\w+)\}/g, (_m, n) => String(p?.[n] ?? ''))

type Pure = {
  agentPkgCardState: (pkg: Record<string, unknown>, view: Record<string, unknown>, installed: Record<string, unknown>) => Record<string, unknown>
  agentPkgDecisions: (check: unknown, answers: Record<string, string>) => { missing: string[]; body: Record<string, string> }
  agentPkgRetryMinutes: (d: unknown) => number | null
  agentPkgUpdateErrorText: (d: unknown) => string
  agentPkgUpdateErrorIndex: (d: unknown, apply: boolean) => number
}
function pure(dict = EN): Pure {
  const ctx: Record<string, unknown> = { t: tFor(dict), ownerSessionText: () => '', URL }
  vm.runInNewContext(`${BLOCK}\nthis.f = { agentPkgCardState, agentPkgDecisions, agentPkgRetryMinutes, agentPkgUpdateErrorText, agentPkgUpdateErrorIndex }`, ctx)
  return ctx.f as Pure
}

// ---- hand-built change lists, in the server's own types ----
const H = (c: string) => c.repeat(64)
function item(path: string, over: Partial<ChangeItem>): ChangeItem {
  return {
    path, disk: path.startsWith('skills/') ? `.claude/${path}` : (path === 'CLAUDE.md' ? 'PACKAGE.md' : path),
    state: 'clean', action: 'keep', installedSha256: H('a'), diskSha256: H('a'), newSha256: H('b'), choices: null, texts: null, ...over,
  } as ChangeItem
}
const BOTH = ['take-package', 'keep-mine'] as const
const decide = (path: string, over: Partial<ChangeItem> = {}) => item(path, {
  state: 'modified', action: 'decide', diskSha256: H('c'), choices: [...BOTH], texts: { disk: 'mine', package: 'new', diskTruncated: false }, ...over,
})
function list(items: ChangeItem[], skillFolders: SkillFolder[] = []): ChangeList {
  return {
    name: 'videos', slug: 'videos', kind: 'upgrade', installed: { version: '1.0.0', payloadSha256: H('1') },
    available: { version: '1.1.0', payloadSha256: H('2'), minMarveenVersion: '1.0.0' }, planId: H('9'), items,
    summary: { write: 0, delete: 0, keep: 0, decide: 0 }, skillFolders,
  }
}
// quarantine off: per-file decisions only, one of them required (a missing SOUL.md takes only the package)
const PLAIN = list([
  decide('SOUL.md', { state: 'missing', diskSha256: null, choices: ['take-package'], texts: { disk: null, package: 'soul', diskTruncated: false } }),
  decide('CLAUDE.md'),
  decide('skills/felirat/SKILL.md', { newSha256: null, texts: { disk: 'mine', package: null, diskTruncated: false } }),
  item('skills/felirat/a.md', { action: 'write' }),
])
// quarantine on: two folders; one holds a per-file decision of its own (filePaths), the other none
const QUAR = list([
  decide('CLAUDE.md'),
  decide('skills/generalt-video/SKILL.md'),
  item('skills/generalt-video/a.md', { action: 'decide', folder: 'skills/generalt-video/' }),
  item('skills/generalt-video/b.md', { state: 'missing', action: 'decide', diskSha256: null, folder: 'skills/generalt-video/' }),
  item('skills/indexkep/x.md', { action: 'decide', newSha256: null, folder: 'skills/indexkep/' }),
], [
  { folder: 'skills/generalt-video/', action: 'decide', choices: [...BOTH], paths: ['skills/generalt-video/a.md', 'skills/generalt-video/b.md'], filePaths: ['skills/generalt-video/SKILL.md'], mixedWarning: true },
  { folder: 'skills/indexkep/', action: 'decide', choices: [...BOTH], paths: ['skills/indexkep/x.md'], filePaths: [], mixedWarning: false },
])

/** Every answer set over the keys: each key unanswered or one of its allowed choices. */
function answerSets(l: ChangeList): Array<Record<string, string>> {
  const keys: Array<[string, readonly string[]]> = [
    ...l.skillFolders.map((f) => [f.folder, f.choices] as [string, readonly string[]]),
    ...l.items.filter((i) => i.action === 'decide' && i.folder === undefined).map((i) => [i.path, i.choices ?? []] as [string, readonly string[]]),
  ]
  let sets: Array<Record<string, string>> = [{}]
  for (const [k, choices] of keys) sets = sets.flatMap((s) => [s, ...choices.map((c) => ({ ...s, [k]: c }))])
  return sets
}

describe('the decisions the dialog sends equal what the server requires (MIOPKGUPDBTN1217, update.ts checkDecisions)', () => {
  const f = pure()
  for (const [name, l] of [['quarantine off', PLAIN], ['quarantine on, folders', QUAR]] as const) {
    it(`${name}: for every answer set, missing == decision_required.paths, and a complete body passes`, () => {
      const sets = answerSets(l)
      expect(sets.length).toBeGreaterThan(10)
      let complete = 0
      for (const answers of sets) {
        const { missing, body } = f.agentPkgDecisions(JSON.parse(JSON.stringify(l)), answers)
        const server = checkDecisions(l, body)
        if (missing.length === 0) {
          complete++
          expect(server.ok, JSON.stringify(answers)).toBe(true)
        } else {
          expect(server.ok).toBe(false)
          expect(server.ok === false && server.body, JSON.stringify(answers)).toEqual({ error: 'decision_required', paths: missing })
        }
      }
      expect(complete).toBeGreaterThan(0)
    })
  }

  it('a folder kept as mine holds its per-file decision: not missing, not sent', () => {
    const { missing, body } = f.agentPkgDecisions(QUAR, { 'skills/generalt-video/': 'keep-mine', 'skills/generalt-video/SKILL.md': 'take-package', 'skills/indexkep/': 'take-package', 'CLAUDE.md': 'keep-mine' })
    expect(missing).toEqual([])
    expect(body).toEqual({ 'skills/generalt-video/': 'keep-mine', 'skills/indexkep/': 'take-package', 'CLAUDE.md': 'keep-mine' })
    // the server would refuse the contradiction this drops (update.ts:319-324)
    expect(checkDecisions(QUAR, { ...body, 'skills/generalt-video/SKILL.md': 'take-package' }).ok).toBe(false)
  })

  it('a choice the item does not allow, or a key the check did not give, is never sent', () => {
    const { missing, body } = f.agentPkgDecisions(PLAIN, { 'SOUL.md': 'keep-mine', 'nope.md': 'take-package', 'CLAUDE.md': 'maybe' })
    expect(body).toEqual({})
    expect(missing).toEqual(['CLAUDE.md', 'SOUL.md', 'skills/felirat/SKILL.md'])
  })
})

describe('the card: update state and its lock (V11)', () => {
  const f = pure()
  const pkg = { slug: 'videos', version: '1.1.0', min_marveen_version: '1.56.0', kid: 'k1' }
  const installed = { videos: { name: 'videos', version: '1.0.0', running: true } }
  const view = (over: Record<string, unknown> = {}) => ({ catalog: { access: 'full' }, knownKids: ['k1'], marveenVersion: '1.56.0', ...over })

  it('a newer catalog version is an update; this build can take it: no lock', () => {
    expect(f.agentPkgCardState(pkg, view(), installed)).toMatchObject({ kind: 'update', lock: null })
  })
  it('an older Marveen locks it and names both versions', () => {
    expect(f.agentPkgCardState(pkg, view({ marveenVersion: '1.55.0' }), installed)).toMatchObject({ kind: 'update', lock: { reason: 'old', need: '1.56.0', have: '1.55.0' } })
  })
  it('an unknown signing key locks it', () => {
    expect(f.agentPkgCardState(pkg, view({ knownKids: ['k2'] }), installed)).toMatchObject({ kind: 'update', lock: { reason: 'kid' } })
  })
  it('the account no longer matters once installed (an access refusal comes from the check), and the same version stays installed', () => {
    expect(f.agentPkgCardState(pkg, view({ catalog: { access: 'none' } }), installed)).toMatchObject({ kind: 'update', lock: null })
    expect(f.agentPkgCardState({ ...pkg, version: '1.0.0' }, view(), installed)).toEqual({ kind: 'installed', installed: installed.videos })
  })
})

describe('texts and errors of the update', () => {
  it('every agentCatalog.upd key is in both languages', () => {
    const keys = (d: Record<string, string>) => Object.keys(d).filter((k) => k.startsWith('agentCatalog.upd.')).sort()
    expect(keys(EN).length).toBeGreaterThan(50)
    expect(keys(HU)).toEqual(keys(EN))
    // every key the code names (static ones) exists
    for (const m of BLOCK.matchAll(/'agentCatalog\.upd\.([a-z_.]+)'/g)) expect(EN[`agentCatalog.upd.${m[1]}`], m[1]).toBeTruthy()
  })

  it('V14: the damaged-record text, word for word as the host approved it', () => {
    expect(HU['agentCatalog.err.manifest_unreadable']).toBe('Az ügynök csomag-adatai sérültek, ezért a frissítés nem indult el. Semmi nem változott. Írj nekünk a hello@marveen.io címre, és segítünk.')
  })

  it('V13: a 429 says in how many minutes, rounded up; without a number the old text stays', () => {
    const f = pure(HU)
    expect(f.agentPkgRetryMinutes({ retryAfterSeconds: 61 })).toBe(2)
    expect(f.agentPkgRetryMinutes({ retryAfterSeconds: 0 })).toBe(1)
    expect(f.agentPkgRetryMinutes({ retryAfterSeconds: null })).toBe(null)
    expect(f.agentPkgUpdateErrorText({ error: 'rate_limited', retryAfterSeconds: 600 })).toBe('Túl sok kérés. Próbáld újra 10 perc múlva.')
    expect(f.agentPkgUpdateErrorText({ error: 'rate_limited', retryAfterSeconds: null })).toBe(HU['agentCatalog.err.rate_limited'])
  })

  it('the error step stays inside the three-step lists (the install map defaults to a fourth)', () => {
    const f = pure()
    const codes = ['not_connected', 'download_failed', 'manifest_unreadable', 'unknown_kid', 'package_rejected', 'version_conflict', 'plan_changed', 'path_blocked', 'update_failed', 'whatever']
    for (const c of codes) for (const apply of [false, true]) {
      const i = f.agentPkgUpdateErrorIndex({ error: c }, apply)
      expect(i, `${c} ${apply}`).toBeGreaterThanOrEqual(0)
      expect(i, `${c} ${apply}`).toBeLessThanOrEqual(2)
    }
    expect(f.agentPkgUpdateErrorIndex({ error: 'unknown_kid' }, false)).toBe(1)
    expect(f.agentPkgUpdateErrorIndex({ error: 'path_blocked' }, true)).toBe(2)
  })
})

// ---- the dialog on a fake DOM ----
type Node = {
  tag: string; className: string; textContent: string; children: Node[]; parentElement: Node | null
  disabled?: boolean; hidden?: boolean; open?: boolean; id?: string; removed?: boolean; closed?: boolean
  listeners: Record<string, Array<() => unknown>>; attrs: Record<string, string>
  append: (...c: Node[]) => void
  replaceChildren: (...c: Node[]) => void
  addEventListener: (ev: string, fn: () => unknown) => void
  setAttribute: (k: string, v: string) => void
  classList: { add: (c: string) => void; remove: (c: string) => void }
  remove: () => void
  _closeCheck?: () => Promise<boolean>
}
const walk = (n: Node): Node[] => [n, ...n.children.flatMap(walk)]
const el = (tag: string): Node => {
  const n = { tag, className: '', textContent: '', children: [], parentElement: null, listeners: {}, attrs: {} } as unknown as Node
  const adopt = (cs: Node[]) => { for (const c of cs) c.parentElement = n }
  n.append = (...c) => { adopt(c); n.children.push(...c) }
  n.replaceChildren = (...c) => { adopt(c); n.children = c }
  n.addEventListener = (ev, fn) => { (n.listeners[ev] ||= []).push(fn) }
  n.setAttribute = (k, v) => { n.attrs[k] = v }
  n.classList = { add: (c) => { n.className = `${n.className} ${c}`.trim() }, remove: (c) => { n.className = n.className.split(/\s+/).filter((x) => x !== c).join(' ') } }
  n.remove = () => { n.removed = true }
  return n
}
const allText = (n: Node) => walk(n).map((x) => x.textContent).filter(Boolean)
const buttonByText = (root: Node, text: string) => walk(root).filter((x) => x.tag === 'button' && !x.hidden && walk(x).some((y) => y.textContent === text))
const click = async (b: Node) => { for (const fn of b.listeners.click || []) await fn(); await flush() }
const flush = () => new Promise((r) => setImmediate(r))

type Reply = { ok: boolean; body: Record<string, unknown> } | 'throw' | Promise<{ ok: boolean; body: Record<string, unknown> }>
function dialogEnv(replies: { check: Reply[]; apply?: Reply[]; agents?: Reply[] }) {
  const calls: Array<{ url: string; body?: string }> = []
  const timers: Array<() => void> = []
  let reloads = 0
  const bodyEl = el('body')
  const next = async (q: Reply[] | undefined) => {
    const r = q && q.length ? q.shift()! : { ok: false, body: {} }
    if (r === 'throw') throw new Error('network')
    return r
  }
  const ctx: Record<string, unknown> = {
    t: tFor(EN), URL, ownerSessionText: () => '', JSON, Object, Map, Set, Number, Date, Array,
    document: { createElement: el, body: bodyEl, getElementById: (id: string) => { if (id === 'agentCatalogRoot') reloads++; return null } },
    setTimeout: (fn: () => void) => { timers.push(fn) },
    openModal: (o: Node) => { o.className += ' active' },
    attachOverlayCloseGuard: (o: Node, check: () => Promise<boolean>) => { o._closeCheck = check },
    requestOverlayClose: async (o: Node) => { if (o._closeCheck && !(await o._closeCheck())) return; o.closed = true },
    fetch: async (url: string, opts?: { body?: string }) => {
      calls.push({ url, body: opts?.body })
      if (url.endsWith('/package/check')) return next(replies.check)
      if (url.endsWith('/package/apply')) return next(replies.apply)
      if (url === '/api/agents') return next(replies.agents)
      return { ok: false, body: {} }
    },
    readActionReply: async (r: unknown) => r,
  }
  vm.runInNewContext(`${BLOCK}\nthis.api = { agentCatalogUpdateOpen, agentCatalogState }`, ctx)
  const api = ctx.api as { agentCatalogUpdateOpen: (pkg: unknown, installed: unknown) => { overlay: Node; body: Node } | null; agentCatalogState: { busy: boolean } }
  return { api, calls, timers, reloads: () => reloads }
}
const PKG = { slug: 'videos', title: 'Videós asszisztens', version: '1.1.0' }
const INST = { name: 'videos', version: '1.0.0', running: true }
const ok = (body: unknown) => ({ ok: true, body: JSON.parse(JSON.stringify(body)) })

describe('the update dialog (MIOPKGUPDBTN1217, fake DOM)', () => {
  it('Update stays disabled until every decision is made; the apply sends exactly the computed decisions', async () => {
    const env = dialogEnv({ check: [ok({ ...QUAR, skillReport: { findings: { 'external-call': 1 } }, globalNameCollisions: ['indexkep'] })], apply: [ok({ ok: true, kind: 'upgrade', version: '1.1.0', applied: { write: 3, delete: 1, keep: 2 }, keptMine: ['skills/generalt-video/'] })] })
    const ctl = env.api.agentCatalogUpdateOpen(PKG, INST)!
    await flush()
    expect(env.api.agentCatalogState.busy).toBe(true)
    const go = () => buttonByText(ctl.body, EN['agentCatalog.upd.go'])[0]
    expect(go().disabled).toBe(true)
    expect(allText(ctl.body)).toContain(tFor(EN)('agentCatalog.upd.findings', { n: 1 }))
    expect(allText(ctl.body)).toContain(tFor(EN)('agentCatalog.upd.folder_collision', { name: 'indexkep' }))
    // V2: the texts are open
    expect(walk(ctl.body).filter((x) => x.tag === 'details' && x.className === 'ac-upd-text').every((x) => x.open === true)).toBe(true)
    await click(buttonByText(ctl.body, EN['agentCatalog.upd.folder_keep'])[0]) // generalt-video kept: holds its SKILL.md card
    await click(buttonByText(ctl.body, EN['agentCatalog.upd.folder_take'])[1]) // indexkep
    expect(go().disabled).toBe(true)
    await click(buttonByText(ctl.body, EN['agentCatalog.upd.keep'])[0]) // CLAUDE.md
    expect(go().disabled).toBe(false)
    await click(go())
    const apply = env.calls.find((c) => c.url.endsWith('/package/apply'))!
    expect(JSON.parse(apply.body!)).toEqual({ planId: H('9'), decisions: { 'skills/generalt-video/': 'keep-mine', 'skills/indexkep/': 'take-package', 'CLAUDE.md': 'keep-mine' } })
    expect(allText(ctl.body)).toContain(tFor(EN)('agentCatalog.upd.done', { version: '1.1.0' }))
    expect(allText(ctl.body)).toContain('.claude/skills/generalt-video/')
    // closing after an apply removes the overlay, frees the catalog and reloads it
    expect(env.api.agentCatalogUpdateOpen(PKG, INST)).toBe(null)
    const close = buttonByText(ctl.body, EN['agentCatalog.upd.close'])[0]
    await click(close)
    expect(ctl.overlay.closed).toBe(true)
    for (const fn of env.timers) fn()
    expect(ctl.overlay.removed).toBe(true)
    expect(env.api.agentCatalogState.busy).toBe(false)
    expect(env.reloads()).toBe(1)
  })

  it('a close is refused while the apply runs', async () => {
    let finish!: (r: { ok: boolean; body: Record<string, unknown> }) => void
    const pending = new Promise<{ ok: boolean; body: Record<string, unknown> }>((r) => { finish = r })
    const env = dialogEnv({ check: [ok(PLAIN)], apply: [pending] })
    const ctl = env.api.agentCatalogUpdateOpen(PKG, INST)!
    await flush()
    await click(buttonByText(ctl.body, EN['agentCatalog.upd.take'])[0]) // SOUL.md (only choice)
    await click(buttonByText(ctl.body, EN['agentCatalog.upd.keep'])[0]) // CLAUDE.md
    await click(buttonByText(ctl.body, EN['agentCatalog.upd.keep'])[1]) // the removed skill file: keep
    const go = buttonByText(ctl.body, EN['agentCatalog.upd.go'])[0]
    expect(go.disabled).toBe(false)
    void click(go)
    await flush()
    expect(await ctl.overlay._closeCheck!()).toBe(false)
    finish(ok({ ok: true, version: '1.1.0', applied: { write: 1, delete: 0, keep: 0 }, keptMine: [] }))
    await flush(); await flush()
    expect(await ctl.overlay._closeCheck!()).toBe(true)
  })

  it('plan_changed: a fresh check, the notice, and every decision asked again', async () => {
    const env = dialogEnv({ check: [ok(PLAIN), ok(PLAIN)], apply: [{ ok: false, body: { error: 'plan_changed', plan: PLAIN } }] })
    const ctl = env.api.agentCatalogUpdateOpen(PKG, INST)!
    await flush()
    await click(buttonByText(ctl.body, EN['agentCatalog.upd.take'])[0])
    await click(buttonByText(ctl.body, EN['agentCatalog.upd.keep'])[0])
    await click(buttonByText(ctl.body, EN['agentCatalog.upd.keep'])[1])
    await click(buttonByText(ctl.body, EN['agentCatalog.upd.go'])[0])
    await flush()
    expect(env.calls.filter((c) => c.url.endsWith('/package/check'))).toHaveLength(2)
    expect(allText(ctl.body)).toContain(EN['agentCatalog.err.plan_changed'])
    expect(buttonByText(ctl.body, EN['agentCatalog.upd.go'])[0].disabled).toBe(true)
  })

  it('a lost apply answer: the version is measured; at the target it is a success, otherwise the lost text (V12)', async () => {
    for (const [version, expected] of [['1.1.0', tFor(EN)('agentCatalog.upd.done', { version: '1.1.0' })], ['1.0.0', EN['agentCatalog.upd.lost']]] as const) {
      const env = dialogEnv({ check: [ok(PLAIN)], apply: ['throw'], agents: [ok([{ name: 'videos', package: { slug: 'videos', version } }])] })
      const ctl = env.api.agentCatalogUpdateOpen(PKG, INST)!
      await flush()
      await click(buttonByText(ctl.body, EN['agentCatalog.upd.take'])[0])
      await click(buttonByText(ctl.body, EN['agentCatalog.upd.keep'])[0])
      await click(buttonByText(ctl.body, EN['agentCatalog.upd.keep'])[1])
      await click(buttonByText(ctl.body, EN['agentCatalog.upd.go'])[0])
      await flush()
      expect(allText(ctl.body), version).toContain(expected)
    }
  })

  it('a link on a path: said right after the check, Update disabled', async () => {
    const blocked = list([...PLAIN.items, item('skills/felirat/b.md', { state: 'blocked', action: 'keep' })])
    const env = dialogEnv({ check: [ok(blocked)] })
    const ctl = env.api.agentCatalogUpdateOpen(PKG, INST)!
    await flush()
    await click(buttonByText(ctl.body, EN['agentCatalog.upd.take'])[0])
    await click(buttonByText(ctl.body, EN['agentCatalog.upd.keep'])[0])
    await click(buttonByText(ctl.body, EN['agentCatalog.upd.keep'])[1])
    expect(buttonByText(ctl.body, EN['agentCatalog.upd.go'])[0].disabled).toBe(true)
    expect(allText(ctl.body).some((x) => x.startsWith(EN['agentCatalog.err.path_blocked']) && x.includes('.claude/skills/felirat/b.md'))).toBe(true)
  })

  it('a check that finds nothing to update (an earlier apply finished) says so, and the catalog reloads on close', async () => {
    const env = dialogEnv({ check: [ok({ ...PLAIN, kind: 'repair' })] })
    const ctl = env.api.agentCatalogUpdateOpen(PKG, INST)!
    await flush()
    expect(allText(ctl.body)).toContain(EN['agentCatalog.upd.latest'])
    await click(buttonByText(ctl.body, EN['agentCatalog.upd.close'])[0])
    for (const fn of env.timers) fn()
    expect(env.reloads()).toBe(1)
  })

  it('a check error shows its text on its step, with Again', async () => {
    const env = dialogEnv({ check: [{ ok: false, body: { error: 'rate_limited', retryAfterSeconds: 120 } }] })
    const ctl = env.api.agentCatalogUpdateOpen(PKG, INST)!
    await flush()
    expect(allText(ctl.body)).toContain('Too many requests. Try again in 2 min.')
    expect(buttonByText(ctl.body, EN['agentCatalog.upd.again'])).toHaveLength(1)
  })
})
