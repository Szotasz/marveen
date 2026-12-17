// GMAINSLUGFIXDASH1217: Gromzo (mxd) binds an agent only by an id of at most 32 characters (MXD_AGENT_SLUG_RE), but a
// new id could be up to 50 (sanitizeAgentName) and the installer put no limit on the main id it derives from the bot
// name. So a NEW id is cut at 32, in the installer and at the create points (newAgentId), while sanitizeAgentName stays
// at 50 because it also resolves EXISTING ids and skill names. An existing longer id cannot change: the Gromzo panel
// says so BEFORE the click, with the remedy, and does not offer the switch-on; a bad_slug answer says it is lasting.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import vm from 'node:vm'

const LONG_MAIN = 'main-' + 'x'.repeat(35)
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), MAIN_AGENT_ID: LONG_MAIN }))

const { newAgentId, sanitizeAgentName, sanitizeSkillName, NEW_AGENT_ID_MAX } = await import('../web/sanitize.js')
const { brandSlug } = await import('../config.js')
const { listGromzoAgents } = await import('../web/gromzo-agents.js')
const { MXD_AGENT_SLUG_RE } = await import('../web/mxd-dash.js')

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf-8')
const A32 = 'a'.repeat(32)

describe('newAgentId: a new id is at most 32 characters', () => {
  it('cuts at 32, drops a hyphen the cut leaves at the end, and leaves a short name as sanitizeAgentName makes it', () => {
    expect(NEW_AGENT_ID_MAX).toBe(32)
    expect(newAgentId(A32)).toBe(A32)
    expect(newAgentId(A32 + 'b')).toBe(A32)
    expect(newAgentId('a'.repeat(31) + ' bcd')).toBe('a'.repeat(31))
    expect(newAgentId('Árvíztűrő Tükörfúrógép Ügynök Asszisztens')).toBe('arvizturo-tukorfurogep-ugynok-as')
    expect(newAgentId('Lean Writer')).toBe(sanitizeAgentName('Lean Writer'))
    expect(newAgentId('007 Bond')).toBe('007-bond')
    for (const s of ['x'.repeat(60), 'Árvíztűrő Tükörfúrógép Ügynök Asszisztens', 'a b '.repeat(20)]) {
      expect(MXD_AGENT_SLUG_RE.test(newAgentId(s))).toBe(true)
    }
  })

  it('does not touch existing ids: sanitizeAgentName and sanitizeSkillName still keep 50 characters', () => {
    const existing = 'b'.repeat(40)
    expect(sanitizeAgentName(existing)).toBe(existing)
    expect(sanitizeSkillName('aiamindennapokban-billingo-error-triage')).toBe('aiamindennapokban-billingo-error-triage')
    expect(sanitizeAgentName('x'.repeat(60))).toBe('x'.repeat(50))
  })

  it('the four create points derive the id with newAgentId from the same input, so they agree on one name', () => {
    const create = read('src/web/agent-create.ts')
    expect(create).toContain("const rawName = typeof data.name === 'string' ? data.name.trim() : ''\n  const name = newAgentId(rawName)")
    const spec = read('src/web/agent-create-spec.ts')
    expect(spec).toContain('const displayName = (body.name as string).trim()\n  const name = newAgentId(displayName)')
    const routes = read('src/web/routes/agents.ts')
    expect(routes.split("const id = newAgentId(typeof data.name === 'string' ? data.name.trim() : '')").length - 1).toBe(2)
    expect(routes).not.toContain("sanitizeAgentName(typeof data.name === 'string'")
  })
})

// The bot name -> main agent id block, as the installers and the id migration run it.
const INSTALLERS = ['install-macos.sh', 'install-linux.sh', 'scripts/migrate-main-agent-id.sh']
function installerBlock(path: string): string {
  const m = read(path).match(/(?:MAIN_AGENT_ID|NEW_SLUG)=\$\(python3 - "\$BOT_NAME" <<'PYEOF'\n([\s\S]*?)\nPYEOF\n/)
  if (!m) throw new Error(`no id block in ${path}`)
  return m[1]
}
const runBlock = (code: string, botName: string) => {
  const r = spawnSync('python3', ['-I', '-', botName], { input: code, encoding: 'utf-8' })
  if (r.status !== 0) throw new Error(r.stderr)
  return r.stdout.replace(/\n$/, '')
}

describe('installer: the main agent id from the bot name is at most 32 characters', () => {
  it('the block is byte-identical in the macOS and Linux installers and the id migration', () => {
    const [mac, linux, migrate] = INSTALLERS.map(installerBlock)
    expect(linux).toBe(mac)
    expect(migrate).toBe(mac)
  })

  for (const path of INSTALLERS) {
    it(`${path}: exactly 32, 33, a cut that ends on a hyphen, accents and spaces, empty`, () => {
      const code = installerBlock(path)
      const cases: [string, string][] = [
        [A32, A32],
        [A32 + 'b', A32],
        ['a'.repeat(31) + ' bcd', 'a'.repeat(31)],
        ['Árvíztűrő Tükörfúrógép Ügynök Asszisztens', 'arvizturo-tukorfurogep-ugynok-as'],
        ['007 Bond', '007-bond'],
        ['My Assistant', 'my-assistant'],
        ['!!!', 'marveen'],
      ]
      for (const [bot, id] of cases) {
        expect(runBlock(code, bot), bot).toBe(id)
        // the TS mirror agrees, so the service label derivation stays provable
        expect(brandSlug(bot), bot).toBe(id)
      }
    })
  }
})

describe('Gromzo panel: an id Gromzo does not bind is marked before the click', () => {
  it('the list row says badSlug for an id over 32, main and sub-agent alike, and not for a 32 character one', async () => {
    const LONG = 'c'.repeat(33)
    const rows = await listGromzoAgents({
      call: async () => { throw new Error('no mxd call expected') },
      agents: () => [LONG_MAIN, LONG, A32, '007-bond'],
      readFlag: () => false, writeFlag: () => {}, displayName: (s: string) => s, isRunning: () => true,
      held: async () => new Set<string>(), readAvatar: () => ({ ok: false, code: 'no_avatar' }),
      avatarProblem: () => null, restartOne: () => {}, now: () => 1_000_000,
    } as never)
    const by = new Map(rows.map((r) => [r.slug, r]))
    expect(by.get(LONG_MAIN)?.main).toBe(true)
    expect(by.get(LONG_MAIN)?.badSlug).toBe(true)
    expect(by.get(LONG)?.badSlug).toBe(true)
    expect(by.get(A32)?.badSlug).toBe(false)
    // a digit first is not marked: the controller's own fix takes it (GMAINSLUGFIXCTL1217)
    expect(by.get('007-bond')?.badSlug).toBe(false)
  })

  // The REAL render() of web/app.js (setupGromzoAgents), run in node:vm with a small hand-made DOM.
  const APP = read('web/app.js')
  function renderSource(): string {
    const from = APP.indexOf('function setupGromzoAgents()')
    const start = APP.indexOf('function render() {', from)
    if (from < 0 || start < 0) throw new Error('no render in setupGromzoAgents')
    let depth = 0
    for (let i = APP.indexOf('{', start); i < APP.length; i++) {
      if (APP[i] === '{') depth++
      else if (APP[i] === '}' && --depth === 0) return APP.slice(start, i + 1)
    }
    throw new Error('unbalanced render')
  }
  type El = { tag: string, className: string, textContent: string, dataset: Record<string, string>, children: El[], attrs: Record<string, string>,
    disabled?: boolean, append: (...c: El[]) => void, replaceChildren: () => void, setAttribute: (k: string, v: string) => void,
    addEventListener: () => void, querySelectorAll: () => El[] }
  const el = (tag: string): El => {
    const e: El = { tag, className: '', textContent: '', dataset: {}, children: [], attrs: {},
      append: (...c) => { e.children.push(...c) }, replaceChildren: () => { e.children = [] },
      setAttribute: (k, v) => { e.attrs[k] = v }, addEventListener: () => {}, querySelectorAll: () => [] }
    return e
  }
  const all = (e: El): El[] => [e, ...e.children.flatMap(all)]
  const dict = (lang: 'hu' | 'en') => {
    const src = read(`web/lang/${lang}.js`)
    return (key: string) => {
      const m = src.match(new RegExp(`'${key.replace(/\./g, '\\.')}': '((?:[^'\\\\]|\\\\.)*)'`))
      return m ? m[1].replace(/\\'/g, "'") : key
    }
  }
  function render(rows: object[], lang: 'hu' | 'en') {
    const listEl = el('ul')
    const ctx = vm.createContext({
      listEl, rows, local: new Map(), t: dict(lang), Date,
      document: { createElement: el, activeElement: null },
      stateOf: () => ({ text: '', cls: '' }), nameFieldShown: () => false, nameFor: () => '',
      switchOn: () => {}, switchOff: () => {}, restartMain: () => {},
    })
    vm.runInContext(`${renderSource()}\nrender()`, ctx)
    return listEl.children
  }
  const row = (slug: string, over: object = {}) => ({ slug, name: slug, main: false, gromzo: false, held: false, avatarProblem: null,
    pendingUntil: null, mainLaunch: null, protection: null, badSlug: false, ...over })

  for (const lang of ['hu', 'en'] as const) {
    it(`${lang}: the reason and the remedy, main and sub-agent apart, and no switch-on for a bad id`, () => {
      const t = dict(lang)
      const [mainLi, subLi, okLi, onLi] = render([
        row(LONG_MAIN, { main: true, badSlug: true }),
        row('c'.repeat(33), { badSlug: true }),
        row(A32),
        row('d'.repeat(33), { badSlug: true, gromzo: true }),
      ], lang)
      const marks = (li: El) => all(li).filter((e) => e.dataset.gromzoBadSlug !== undefined)
      const buttons = (li: El) => all(li).filter((e) => e.tag === 'button').map((b) => b.textContent)
      expect(marks(mainLi).map((e) => e.textContent)).toEqual([t('gromzo.agents.badslug.main')])
      expect(marks(subLi).map((e) => e.textContent)).toEqual([t('gromzo.agents.badslug.sub')])
      expect(t('gromzo.agents.badslug.main')).toContain('32')
      expect(t('gromzo.agents.badslug.sub')).toContain('32')
      expect(buttons(mainLi)).not.toContain(t('gromzo.agents.btn.on'))
      expect(buttons(subLi)).not.toContain(t('gromzo.agents.btn.on'))
      expect(marks(okLi)).toHaveLength(0)
      expect(buttons(okLi)).toContain(t('gromzo.agents.btn.on'))
      // one already on Gromzo keeps its switch-off, so the owner can still take it off
      expect(buttons(onLi)).toContain(t('gromzo.agents.btn.off'))
    })

    it(`${lang}: bad_slug has its own lasting sentence, not the generic one and no "try again"`, () => {
      const t = dict(lang)
      const s = t('gromzo.agents.err.bad_slug')
      expect(s).not.toBe(t('gromzo.agents.err.bad_request'))
      expect(s).not.toMatch(lang === 'hu' ? /próbáld újra/i : /try again later/i)
      expect(s).toMatch(lang === 'hu' ? /újrapróbálással nem javul/ : /trying again will not change that/)
    })
  }
})

describe('the create wizard takes at most 32 characters for a name', () => {
  it('the name field carries maxlength="32"; no character makes the id longer than the text, so the field bounds the id', () => {
    expect(read('web/index.html')).toContain('<input type="text" id="agentName" maxlength="32"')
    // sanitizeAgentName never turns one character into more than it was (measured over all of Unicode for the PR)
    for (const s of ['Árvíztűrő', 'ﬁ ligature', 'Ångström', 'a\u00a0b', '한국어 ab', '😀 x']) {
      expect(sanitizeAgentName(s).length).toBeLessThanOrEqual(s.length)
    }
  })
})
