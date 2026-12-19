import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// AGENTEXTRAPLUGINS1218. Same sandbox as agent-skill-overrides.test.ts: homedir() -> the shared ~/.claude, the
// mocked agentDir() -> where the isolated config dir is provisioned. readAgentExtraPlugins is NOT mocked: it reads
// agent-config.json through the module's own agentDir (AGENTS_BASE_DIR), so the test writes the file there too,
// under a name no real agent uses, and removes it afterwards (the agent-voice-config test does the same).
const NAME = 'xplug-test-agent'
let SANDBOX = ''
vi.mock('node:os', async (orig) => {
  const actual = await orig<typeof import('node:os')>()
  return { ...actual, homedir: () => join(SANDBOX, 'home') }
})
vi.mock('../web/agent-config.js', async (orig) => {
  const actual = await orig<typeof import('../web/agent-config.js')>()
  return { ...actual, agentDir: (name: string) => join(SANDBOX, 'agents', name) }
})

const { ensureIsolatedChannelConfigDir, CHANNEL_PLUGIN_IDS } = await import('../web/agent-process.js')
const { AGENTS_BASE_DIR, extraPluginsError, readAgentExtraPlugins } = await import('../web/agent-config.js')
const { LAUNCHER_CHANNEL_PLUGIN_IDS, GROMZO_CHANNEL_PLUGIN_ID } = await import('../web/plugin-ids.js')
const { GROMZO_PLUGIN_KEY } = await import('../web/gromzo-marketplace.js')
const { GROMZO_PLUGIN_ID } = await import('../web/agent-extra-channels.js')
const { getProvider } = await import('../channel-provider.js')

const REAL_DIR = join(AGENTS_BASE_DIR, NAME)
const SHOPIFY = 'shopify-ai-toolkit@claude-plugins-official'
const SHARED_ENABLED = {
  'superpowers@claude-plugins-official': true,
  'telegram@claude-plugins-official': true,
  [SHOPIFY]: false,
}

function writeConfig(cfg: Record<string, unknown>): void {
  writeFileSync(join(REAL_DIR, 'agent-config.json'), JSON.stringify(cfg))
}

function provision(provider: 'telegram' | null = null): Record<string, boolean> {
  const cfg = ensureIsolatedChannelConfigDir(NAME, provider)!
  return JSON.parse(readFileSync(join(cfg, 'settings.json'), 'utf-8')).enabledPlugins
}

beforeEach(() => {
  SANDBOX = mkdtempSync(join(tmpdir(), 'xplug-'))
  mkdirSync(join(SANDBOX, 'home', '.claude'), { recursive: true })
  writeFileSync(join(SANDBOX, 'home', '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: SHARED_ENABLED }))
  mkdirSync(join(SANDBOX, 'agents', NAME), { recursive: true })
  mkdirSync(REAL_DIR, { recursive: true })
})
afterEach(() => {
  rmSync(SANDBOX, { recursive: true, force: true })
  rmSync(REAL_DIR, { recursive: true, force: true })
})

describe('per-agent extraPlugins in the provisioned settings.json', () => {
  it('enables a listed plugin the shared file has off, and keeps the rest of the shared map', () => {
    writeConfig({ extraPlugins: [SHOPIFY] })
    const p = provision()
    expect(p[SHOPIFY]).toBe(true)
    expect(p['superpowers@claude-plugins-official']).toBe(true)
  })

  it('enables a plugin the shared file does not name at all', () => {
    writeConfig({ extraPlugins: ['other-plugin@some-market'] })
    expect(provision()['other-plugin@some-market']).toBe(true)
  })

  it('without the field the shared map is copied (the shared false stays false)', () => {
    expect(provision()[SHOPIFY]).toBe(false)
  })

  it('an agent without agent-config.json gets the shared map', () => {
    rmSync(REAL_DIR, { recursive: true, force: true })
    expect(provision()[SHOPIFY]).toBe(false)
  })

  it('survives a re-provision (the restart that used to drop it)', () => {
    writeConfig({ extraPlugins: [SHOPIFY] })
    provision()
    expect(provision()[SHOPIFY]).toBe(true)
  })

  it('a removed entry takes effect at the next provision (own enabledPlugins is still not inherited)', () => {
    writeConfig({ extraPlugins: [SHOPIFY] })
    expect(provision()[SHOPIFY]).toBe(true)
    writeConfig({})
    expect(provision()[SHOPIFY]).toBe(false)
  })

  it('cannot turn a channel plugin back on: the channel scope still decides', () => {
    writeConfig({ extraPlugins: [CHANNEL_PLUGIN_IDS.telegram, SHOPIFY] })
    const p = provision(null)
    expect(p[CHANNEL_PLUGIN_IDS.telegram]).toBe(false)
    // The whole field is refused, so nothing from it is enabled.
    expect(p[SHOPIFY]).toBe(false)
  })

  it('cannot turn the Gromzo channel plugin on for an agent the Gromzo setting left out', () => {
    writeConfig({ extraPlugins: ['gromzo-channel@gromzo-local', SHOPIFY] })
    const p = provision(null)
    expect(p['gromzo-channel@gromzo-local']).not.toBe(true)
    expect(p[SHOPIFY]).toBe(false)
  })

  it('an invalid field enables nothing', () => {
    writeConfig({ extraPlugins: 'shopify-ai-toolkit@claude-plugins-official' })
    expect(provision()[SHOPIFY]).toBe(false)
  })

  it('leaves the channel scope of a channel agent as it was', () => {
    writeConfig({ extraPlugins: [SHOPIFY] })
    const p = provision('telegram')
    expect(p[CHANNEL_PLUGIN_IDS.telegram]).toBe(true)
    expect(p[CHANNEL_PLUGIN_IDS.slack]).toBe(false)
    expect(p[SHOPIFY]).toBe(true)
  })
})

describe('extraPlugins validation and reading', () => {
  it('accepts plugin ids and an empty array', () => {
    expect(extraPluginsError([SHOPIFY, 'a.b_c-d@m-1'])).toBeNull()
    expect(extraPluginsError([])).toBeNull()
  })

  it('rejects other shapes, malformed ids and channel plugins', () => {
    expect(extraPluginsError(SHOPIFY)).toMatch(/must be an array/)
    expect(extraPluginsError({ [SHOPIFY]: true })).toMatch(/must be an array/)
    expect(extraPluginsError(['shopify-ai-toolkit'])).toMatch(/not a "<plugin>@<marketplace>" id/)
    expect(extraPluginsError(['a@b@c'])).toMatch(/not a/)
    expect(extraPluginsError([' a@b'])).toMatch(/not a/)
    expect(extraPluginsError([42])).toMatch(/not a/)
    expect(extraPluginsError([CHANNEL_PLUGIN_IDS.slack])).toMatch(/channel plugin/)
  })

  // One list (plugin-ids.ts LAUNCHER_CHANNEL_PLUGIN_IDS) and a test for each id in it, the literal ones included, so a
  // list that silently loses an id fails here and not in production.
  it.each([
    'telegram@claude-plugins-official',
    'slack-channel@marveen-marketplace',
    'discord@claude-plugins-official',
    'googlechat@claude-channel-googlechat',
    'teams@marveen-marketplace',
    'gromzo-channel@gromzo-local',
  ])('refuses the launcher channel plugin %s', (id) => {
    expect(LAUNCHER_CHANNEL_PLUGIN_IDS).toContain(id)
    expect(extraPluginsError([id])).toMatch(/channel plugin/)
    expect(extraPluginsError([SHOPIFY, id])).toMatch(/channel plugin/)
  })

  it('refuses every id in the launcher list, and the list holds the channel ids and Gromzo, nothing else', () => {
    expect([...LAUNCHER_CHANNEL_PLUGIN_IDS].sort()).toEqual([...Object.values(CHANNEL_PLUGIN_IDS), GROMZO_CHANNEL_PLUGIN_ID].sort())
    for (const id of LAUNCHER_CHANNEL_PLUGIN_IDS) expect(extraPluginsError([id])).toMatch(/channel plugin/)
  })

  it('the Gromzo id the launcher and the marketplace writer use is the one in the list', () => {
    expect(GROMZO_PLUGIN_ID).toBe(GROMZO_CHANNEL_PLUGIN_ID)
    expect(GROMZO_PLUGIN_KEY).toBe(GROMZO_CHANNEL_PLUGIN_ID)
  })

  it('refuses the plugin id of every channel provider, gromzo included', () => {
    for (const type of ['telegram', 'slack', 'discord', 'googlechat', 'teams', 'gromzo'] as const) {
      expect(extraPluginsError([getProvider(type).pluginId])).toMatch(/channel plugin/)
    }
  })

  it('refuses a channel plugin by its name from any marketplace, and lets a different name through', () => {
    expect(extraPluginsError(['telegram@other-market'])).toMatch(/channel plugin/)
    expect(extraPluginsError(['gromzo-channel@my-local'])).toMatch(/channel plugin/)
    expect(extraPluginsError(['telegram-tools@other-market'])).toBeNull()
    expect(extraPluginsError(['other@gromzo-local'])).toBeNull()
  })

  it('reads a de-duplicated list, and null for a missing, empty or invalid field', () => {
    writeConfig({ extraPlugins: [SHOPIFY, SHOPIFY] })
    expect(readAgentExtraPlugins(NAME)).toEqual([SHOPIFY])
    writeConfig({ extraPlugins: [] })
    expect(readAgentExtraPlugins(NAME)).toBeNull()
    writeConfig({})
    expect(readAgentExtraPlugins(NAME)).toBeNull()
    writeConfig({ extraPlugins: ['nope'] })
    expect(readAgentExtraPlugins(NAME)).toBeNull()
    writeFileSync(join(REAL_DIR, 'agent-config.json'), '{not json')
    expect(readAgentExtraPlugins(NAME)).toBeNull()
  })
})
