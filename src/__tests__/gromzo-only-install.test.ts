// GINSTALLNAME1229: an install that uses Gromzo alone (no Telegram or other channel token), with a renamed main agent.
// The dashboard told its owner that nobody can message the main agent. The real GET /api/marveen on a fixture install
// with a fake mxd, the reach rule, and the real banner code of web/app.js.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startFakeMxdDash, type FakeMxdDash } from './helpers/fake-mxd-dash.js'

const tmp = mkdtempSync(join(tmpdir(), 'gromzo-only-'))
mkdirSync(join(tmp, 'store'))
const realHome = process.env.HOME
process.env.HOME = tmp // the legacy ~/.claude/channels fallback: never the developer's own token
const env: Record<string, string> = {}
const live = { loaded: true as boolean | null, pane: null as string | null }
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: tmp, CHANNEL_PROVIDER: 'telegram' }))
vi.mock('../env.js', async (orig) => ({
  ...(await orig<typeof import('../env.js')>()),
  readEnvFile: (keys?: string[]) => (keys ? Object.fromEntries(keys.filter((k) => k in env).map((k) => [k, env[k]!])) : { ...env }),
}))
vi.mock('../web/main-gromzo.js', async (orig) => ({ ...(await orig<typeof import('../web/main-gromzo.js')>()), mainSessionLoadsGromzo: () => live.loaded }))
vi.mock('../web/agent-process.js', async (orig) => ({ ...(await orig<typeof import('../web/agent-process.js')>()), capturePane: () => live.pane }))

const { MAIN_AGENT_ID } = await import('../config.js')
const { MAIN_GROMZO_PLUGIN_ID } = await import('../web/main-gromzo-launch.js')
const { mainGromzoReach } = await import('../web/main-gromzo-reach.js')
const { tryHandleMarveen } = await import('../web/routes/marveen.js')

let fake: FakeMxdDash
let server: http.Server
beforeAll(async () => {
  fake = await startFakeMxdDash()
  env.MXD_DASH_SOCK = fake.path
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    await tryHandleMarveen({ req, res, path: url.pathname, method: req.method || 'GET', url } as never, tmp)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
})
afterAll(async () => {
  server.close()
  await fake.close()
  if (realHome === undefined) delete process.env.HOME
  else process.env.HOME = realHome
  rmSync(tmp, { recursive: true, force: true })
})

const gromzoOn = () => writeFileSync(join(tmp, '.env'), `CHANNEL_PLUGINS_EXTRA=${MAIN_GROMZO_PLUGIN_ID}\n`)
const tokenDir = join(tmp, '.claude', 'channels', 'telegram')
beforeEach(() => {
  writeFileSync(join(tmp, '.env'), '')
  rmSync(tokenDir, { recursive: true, force: true })
  fake.script.clear()
  fake.seen.length = 0
  live.loaded = true
  live.pane = null
})
const UP = { ok: true, running: true, linked: true, agents: { running: [MAIN_AGENT_ID] } }
const overview = async () => await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/marveen`)).json() as Record<string, unknown>

const app = readFileSync(join(import.meta.dirname, '..', '..', 'web', 'app.js'), 'utf-8')
const bannerSrc = app.slice(app.indexOf('const MAIN_CHANNEL_PROVIDER_LABELS = '), app.indexOf('async function refreshMainChannelUnconfBanner'))
// What the owner sees for one /api/marveen answer: null = no banner.
function banner(m: unknown): { text: string, button: string } | null {
  const els: Record<string, { hidden: boolean, textContent: string }> = {}
  for (const id of ['mainChannelUnconfBanner', 'mainChannelUnconfBannerText', 'mainChannelUnconfSetup']) els[id] = { hidden: true, textContent: '' }
  new Function('document', 't', `${bannerSrc}\nreturn updateMainChannelUnconfBanner`)({ getElementById: (id: string) => els[id] ?? null }, (k: string) => k)(m)
  return els.mainChannelUnconfBanner!.hidden ? null : { text: els.mainChannelUnconfBannerText!.textContent, button: els.mainChannelUnconfSetup!.textContent }
}

describe('the dashboard on an install without a channel token', () => {
  it('Gromzo alone, and it works: no banner', async () => {
    gromzoOn()
    fake.script.set('status', UP)
    const m = await overview()
    expect(m.mainChannelUnconfigured).toBe('telegram')
    expect(banner(m)).toBeNull()
    expect(m.mainGromzo).toBe('ok')
  })

  it('no Gromzo and no other channel: the banner stays as it was', async () => {
    live.loaded = false
    const m = await overview()
    expect(banner(m)).toEqual({ text: 'main_channel.unconfigured.banner', button: 'main_channel.unconfigured.action' })
    expect(m.mainGromzo).toBe('off')
    expect(fake.seen).toEqual([])
  })

  it('Gromzo is switched on but not linked: the banner says that, not a missing token', async () => {
    gromzoOn()
    fake.script.set('status', { ...UP, linked: false })
    const m = await overview()
    expect(banner(m)).toEqual({ text: 'main_channel.gromzo_down.banner', button: 'main_channel.gromzo_down.action' })
    expect(m.mainGromzo).toBe('down')
  })

  it('the session itself is not signed in: down', async () => {
    gromzoOn()
    fake.script.set('status', UP)
    live.pane = 'Not logged in · Please run /login'
    expect((await overview()).mainGromzo).toBe('down')
  })

  it('a token is there: no banner, and mxd is not asked', async () => {
    gromzoOn()
    mkdirSync(tokenDir, { recursive: true })
    writeFileSync(join(tokenDir, '.env'), 'TELEGRAM_BOT_TOKEN=123456:fixture\n')
    const m = await overview()
    expect(m.mainChannelUnconfigured).toBeNull()
    expect(m.mainGromzo).toBeNull()
    expect(banner(m)).toBeNull()
    expect(fake.seen).toEqual([])
  })
})

describe('the reach rule', () => {
  const reach = (over: Partial<NonNullable<Parameters<typeof mainGromzoReach>[0]>> = {}) =>
    mainGromzoReach({ flagOn: () => true, loaded: () => true, pane: () => null, status: async () => UP, mainSlug: MAIN_AGENT_ID, ...over })
  it('ok, also with an unreadable pane and an mxd that does not list its agents yet', async () => {
    expect(await reach()).toBe('ok')
    expect(await reach({ loaded: () => null })).toBe('ok')
    expect(await reach({ status: async () => ({ ok: true, running: true, linked: true }) })).toBe('ok')
    expect(await reach({ status: async () => ({ ...UP, agents: { running: null } }) })).toBe('ok')
  })
  it('switched off: off; but a session that still has the plugin is on Gromzo until its restart', async () => {
    expect(await reach({ flagOn: () => false, loaded: () => false })).toBe('off')
    expect(await reach({ flagOn: () => false, loaded: () => null })).toBe('off')
    expect(await reach({ flagOn: () => false })).toBe('ok')
  })
  it('down: the session has no plugin yet, no sign-in, no channels, or mxd cannot serve the main agent', async () => {
    expect(await reach({ loaded: () => false })).toBe('down')
    expect(await reach({ pane: () => ({ needsReauth: true, channelDown: false }) })).toBe('down')
    expect(await reach({ pane: () => ({ needsReauth: false, channelDown: true }) })).toBe('down')
    expect(await reach({ status: async () => { throw new Error('not_running') } })).toBe('down')
    expect(await reach({ status: async () => ({ ...UP, ok: false }) })).toBe('down')
    expect(await reach({ status: async () => ({ ...UP, running: false }) })).toBe('down')
    expect(await reach({ status: async () => ({ ...UP, held_agents: [MAIN_AGENT_ID] }) })).toBe('down')
    expect(await reach({ status: async () => ({ ...UP, agents: { running: ['zara'] } }) })).toBe('down')
  })
  it('down for the reason mxd names, whatever its list of agents says: null for as long as none can start', async () => {
    const stopped = (stops: unknown, running: unknown = null) => reach({ status: async () => ({ ...UP, agents: { running }, agent_stops: stops }) })
    for (const stop of [{ slug: 'samu', code: 'both_slugs_held' }, { code: 'agent_ids_unreadable' }, { code: 'agent_ids_unwritable' }, { code: 'new_reason' },
      { slug: MAIN_AGENT_ID, code: 'alt_slug_held' }, { slug: MAIN_AGENT_ID, code: 'alt_slug_local', other: 'samu' }, { slug: MAIN_AGENT_ID, code: 'new_reason' }]) {
      expect(await stopped([stop]), JSON.stringify(stop)).toBe('down')
      // Its own agent is out, the others are in: the list is there.
      expect(await stopped([stop], [MAIN_AGENT_ID, 'zara']), JSON.stringify(stop)).toBe('down')
    }
    expect(await stopped([{ slug: 'samu', code: 'alt_slug_held' }, { code: 'agent_ids_unwritable' }]), 'one agent and all of them').toBe('down')
  })
  it('ok when only another agent is stopped, or the reason is malformed', async () => {
    for (const stops of [[{ slug: 'samu', code: 'alt_slug_held' }], [{ slug: 'samu', code: 'alt_slug_local', other: MAIN_AGENT_ID }], [{ slug: 'samu', code: 'new_reason' }],
      [{ slug: '../x', code: 'both_slugs_held' }], [], null]) {
      for (const running of [null, [MAIN_AGENT_ID]]) {
        expect(await reach({ status: async () => ({ ...UP, agents: { running }, agent_stops: stops }) }), JSON.stringify(stops)).toBe('ok')
      }
    }
  })
})

describe('the rest of the page', () => {
  it('the banner button opens the Gromzo card when Gromzo is down, and nothing once it works again', async () => {
    const src = app.slice(app.indexOf('function wireMainChannelUnconfBanner() {'), app.indexOf('// === Update-conflict guard (UPDATECONFLICT1105) ==='))
    for (const [state, want] of [['down', ['page(settings)', 'scroll']], ['ok', []]] as const) {
      const calls: string[] = []
      const card = { open: false, scrollIntoView: () => { calls.push('scroll') } }
      let handler: () => Promise<void> = async () => {}
      const document = { getElementById: (id: string) => id === 'gromzoCard' ? card : { addEventListener: (_e: string, h: () => Promise<void>) => { handler = h } } }
      const deps = {
        refreshMainChannelUnconfBanner: async () => {},
        openAgentDetail: async () => { calls.push('detail') },
        switchAgentTab: () => { calls.push('tab') },
        switchPage: (p: string) => { calls.push(`page(${p})`) },
        mainAgentId: () => MAIN_AGENT_ID,
      }
      new Function('document', 'window', ...Object.keys(deps), `${src}\nreturn wireMainChannelUnconfBanner`)(document, { _marveen: { mainGromzo: state } }, ...Object.values(deps))()
      await handler()
      expect(calls).toEqual(want)
      expect(card.open).toBe(state === 'down')
    }
  })

  it('the channel state on the main agent\'s own page follows Gromzo too', () => {
    const line = /document\.getElementById\('agentDetailChStatus'\)\.innerHTML = (m\.mainChannelUnconfigured[\s\S]*?connected'\)\}<\/span>`)/.exec(app)![1]!
    const state = (m: unknown) => /agents\.channel\.\w+/.exec(new Function('m', 't', `return ${line}`)(m, (k: string) => k) as string)![0]
    expect(state({ mainChannelUnconfigured: 'telegram', mainGromzo: 'ok' })).toBe('agents.channel.connected')
    expect(state({ mainChannelUnconfigured: 'telegram', mainGromzo: 'down' })).toBe('agents.channel.gromzo_down')
    expect(state({ mainChannelUnconfigured: 'telegram', mainGromzo: 'off' })).toBe('agents.channel.not_configured')
    expect(state({ mainChannelUnconfigured: null, mainGromzo: null })).toBe('agents.channel.connected')
  })

  it('the new texts exist in both languages, without a dash', () => {
    for (const lang of ['hu', 'en']) {
      const src = readFileSync(join(import.meta.dirname, '..', '..', 'web', 'lang', `${lang}.js`), 'utf-8')
      for (const key of ['main_channel.gromzo_down.banner', 'main_channel.gromzo_down.action', 'agents.channel.gromzo_down']) {
        const text = new RegExp(`'${key.replaceAll('.', '\\.')}': '([^']+)'`).exec(src)?.[1]
        expect(text, `${lang} ${key}`).toBeTruthy()
        expect(text).not.toMatch(/[\u2013\u2014]/)
      }
    }
  })
})
