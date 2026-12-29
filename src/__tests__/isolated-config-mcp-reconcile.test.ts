import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync, chmodSync, statSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Same sandbox shape as isolated-channel-config.test.ts: homedir() and
// agentDir() are redirected into a throwaway temp tree, so nothing here can
// read or write the real ~/.claude of the machine running the suite.
let SANDBOX = ''
vi.mock('node:os', async (orig) => {
  const actual = await orig<typeof import('node:os')>()
  return { ...actual, homedir: () => join(SANDBOX, 'home') }
})
vi.mock('../web/agent-config.js', async (orig) => {
  const actual = await orig<typeof import('../web/agent-config.js')>()
  return { ...actual, agentDir: (name: string) => join(SANDBOX, 'agents', name) }
})

// MCPOROKLES923: a sub-agent now inherits only servers on AGENT_INHERITED_MCP_SERVERS.
// These tests pin the gap-fill and scope-collision behaviour FOR LISTED servers, so
// every name they use is on the list; what an UNLISTED server gets is pinned in
// mcp-inheritance.test.ts.
vi.mock('../settings-store.js', async (orig) => {
  const actual = await orig<typeof import('../settings-store.js')>()
  return {
    ...actual,
    getEffectiveSettingValue: (key: string) =>
      key === 'AGENT_INHERITED_MCP_SERVERS' ? 'gmail,google-drive,cortex,extra,third' : actual.getEffectiveSettingValue(key),
  }
})

const { ensureIsolatedChannelConfigDir } = await import('../web/agent-process.js')

const AGENT = 'testagent'

function sharedDotClaude(): string { return join(SANDBOX, 'home', '.claude.json') }
function isolatedDotClaude(): string {
  return join(SANDBOX, 'agents', AGENT, '.claude-config', '.claude.json')
}
function writeShared(servers: Record<string, unknown>): void {
  writeFileSync(sharedDotClaude(), JSON.stringify({ hasCompletedOnboarding: true, mcpServers: servers }, null, 2))
}
function readIsolated(): Record<string, unknown> {
  return JSON.parse(readFileSync(isolatedDotClaude(), 'utf-8')) as Record<string, unknown>
}
function servers(): Record<string, unknown> {
  return (readIsolated().mcpServers ?? {}) as Record<string, unknown>
}

beforeEach(() => {
  SANDBOX = mkdtempSync(join(tmpdir(), 'mcpseed-'))
  const claude = join(SANDBOX, 'home', '.claude')
  mkdirSync(claude, { recursive: true })
  writeFileSync(join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: {} }))
  mkdirSync(join(SANDBOX, 'agents', AGENT), { recursive: true })
  writeShared({ gmail: { command: 'npx', args: ['gmail-mcp'] } })
})
afterEach(() => { rmSync(SANDBOX, { recursive: true, force: true }) })

describe('isolated config dir: mcpServers reconcile', () => {
  it('propagates a server added to the shared config AFTER the dir was provisioned', () => {
    // First provision: the isolated dir is seeded from the shared config.
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    expect(Object.keys(servers())).toEqual(['gmail'])

    // The operator adds a second server to the shared config, as when rolling
    // one out to a running fleet.
    writeShared({
      gmail: { command: 'npx', args: ['gmail-mcp'] },
      'google-drive': { command: 'npx', args: ['gdrive-mcp'] },
    })

    // Re-provision, i.e. the agent restarts. THIS is the regression from #834:
    // before the fix the new server never arrived here.
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    expect(Object.keys(servers()).sort()).toEqual(['gmail', 'google-drive'])
    expect(servers()['google-drive']).toEqual({ command: 'npx', args: ['gdrive-mcp'] })
  })

  it('never overwrites an entry that already exists in the isolated config', () => {
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')

    // Claude Code (or a deliberate per-agent scoping decision) evolves the
    // entry: same key, different definition.
    const cur = readIsolated()
    cur.mcpServers = { gmail: { command: 'npx', args: ['gmail-mcp'], env: { SCOPE: 'agent-local' } } }
    writeFileSync(isolatedDotClaude(), JSON.stringify(cur, null, 2))

    // The shared config still carries its own, different definition of `gmail`.
    writeShared({
      gmail: { command: 'npx', args: ['gmail-mcp'] },
      'google-drive': { command: 'npx', args: ['gdrive-mcp'] },
    })
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')

    // The evolved entry survives untouched, and the genuinely missing one is added.
    expect(servers().gmail).toEqual({ command: 'npx', args: ['gmail-mcp'], env: { SCOPE: 'agent-local' } })
    expect(servers()['google-drive']).toEqual({ command: 'npx', args: ['gdrive-mcp'] })
  })

  // MCPWRITEGATE1104 D4 (Samu 68033): the one exception to "additive only". A server the seed or the gap-fill
  // provably copied from the shared config goes once the shared config drops it; the agent's own server never does.
  it('takes an INHERITED server back out once the shared config drops it (seed and gap-fill alike)', () => {
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')                       // gmail: seeded, recorded
    writeShared({ gmail: { command: 'npx', args: ['gmail-mcp'] }, extra: { command: 'x' } })
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')                       // extra: gap-filled, recorded
    expect(Object.keys(servers()).sort()).toEqual(['extra', 'gmail'])
    writeShared({})
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    expect(Object.keys(servers())).toEqual([])
    expect(JSON.parse(readFileSync(join(SANDBOX, 'agents', AGENT, '.claude-config', '.marveen-mcp-inherited.json'), 'utf-8'))).toEqual({ servers: [] })
  })

  it('NEVER removes the agent\'s own server (no inherited record), e.g. a voice server it was given by hand', () => {
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    const cur = readIsolated()
    writeFileSync(isolatedDotClaude(), JSON.stringify({ ...cur, mcpServers: { ...servers(), wisprflow: { command: 'w' } } }))
    writeShared({})
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    expect(Object.keys(servers())).toEqual(['wisprflow'])
    expect(servers().wisprflow).toEqual({ command: 'w' })
  })

  it('a pre-provenance config (no record): only the named legacy server Filesystem goes, the rest stays', () => {
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    rmSync(join(SANDBOX, 'agents', AGENT, '.claude-config', '.marveen-mcp-inherited.json'))
    const cur = readIsolated()
    writeFileSync(isolatedDotClaude(), JSON.stringify({ ...cur, mcpServers: { ...servers(), Filesystem: { command: 'npx', args: ['fs', '/'] } } }))
    writeShared({})
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    expect(Object.keys(servers())).toEqual(['gmail'])
  })

  it('keeps an inherited server the shared config still has', () => {
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    expect(Object.keys(servers())).toEqual(['gmail'])
  })

  it('does not touch a non-object mcpServers instead of repairing it', () => {
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    const cur = readIsolated()
    cur.mcpServers = 'corrupted-by-something-else'
    writeFileSync(isolatedDotClaude(), JSON.stringify(cur, null, 2))

    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    expect(readIsolated().mcpServers).toBe('corrupted-by-something-else')
  })

  it('preserves unrelated keys and keeps hasCompletedOnboarding set', () => {
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    const cur = readIsolated()
    cur.projects = { '/some/path': { hasTrustDialogAccepted: true } }
    cur.hasCompletedOnboarding = false
    writeFileSync(isolatedDotClaude(), JSON.stringify(cur, null, 2))

    writeShared({ gmail: { command: 'npx', args: ['gmail-mcp'] }, extra: { command: 'x' } })
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')

    const after = readIsolated()
    // TRUSTPROVISION929: the provisioner adds the folder trust of THIS agent's cwd, so projects gains an entry. The
    // subject here is the unrelated state: the entry that was there comes through untouched.
    expect((after.projects as Record<string, unknown>)['/some/path']).toEqual({ hasTrustDialogAccepted: true })
    expect(after.hasCompletedOnboarding).toBe(true)
    expect(Object.keys(after.mcpServers as object).sort()).toEqual(['extra', 'gmail'])
  })

  it('keeps an 0600 config at 0600 across a reconcile', () => {
    // tmp + rename replaces the inode, so without an explicit mode the new file
    // takes the umask default and a 0600 config silently relaxes to 0644. The
    // mcpServers entries carry env blocks with credentials, and this reconcile
    // is the path that rewrites the file regularly.
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    chmodSync(isolatedDotClaude(), 0o600)
    expect(statSync(isolatedDotClaude()).mode & 0o777).toBe(0o600)

    writeShared({ gmail: { command: 'npx', args: ['gmail-mcp'] }, 'google-drive': { command: 'npx' } })
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')

    // The reconcile really did run (otherwise the mode assertion proves nothing).
    expect(Object.keys(servers()).sort()).toEqual(['gmail', 'google-drive'])
    expect(statSync(isolatedDotClaude()).mode & 0o777).toBe(0o600)
  })

  it('preserves a deliberately wider mode too, rather than forcing 0600', () => {
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    chmodSync(isolatedDotClaude(), 0o644)
    writeShared({ gmail: { command: 'npx', args: ['gmail-mcp'] }, extra: { command: 'x' } })
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    expect(Object.keys(servers()).sort()).toEqual(['extra', 'gmail'])
    expect(statSync(isolatedDotClaude()).mode & 0o777).toBe(0o644)
  })

  it('creates a brand new isolated config owner-only, not at the umask default', () => {
    // First provision: no target existed, so the fallback decides. It must be
    // 0600 rather than whatever the umask happens to be on the host.
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    expect(statSync(isolatedDotClaude()).mode & 0o777).toBe(0o600)
  })

  it('never shadows a server the agent defines in its own project-scope .mcp.json', () => {
    // The agent owns `cortex` at project scope, with ITS token.
    writeFileSync(
      join(SANDBOX, 'agents', AGENT, '.mcp.json'),
      JSON.stringify({ mcpServers: { cortex: { url: 'https://cortex.example/mcp', headers: { Authorization: 'Bearer agent-own-token' } } } }),
    )
    // The router's shared config carries the SAME name with a DIFFERENT token.
    writeShared({
      gmail: { command: 'npx', args: ['gmail-mcp'] },
      cortex: { url: 'https://cortex.example/mcp', headers: { Authorization: 'Bearer router-token' } },
    })

    ensureIsolatedChannelConfigDir(AGENT, 'telegram')

    // `cortex` must NOT land in the isolated (local-scope) config: local wins
    // over project, so copying it would replace the agent's own credential with
    // the router's and kill the whole server for that agent.
    expect(servers().cortex).toBeUndefined()
    // The genuine gap is still filled -- the fix must not disable #834.
    expect(servers().gmail).toEqual({ command: 'npx', args: ['gmail-mcp'] })
  })

  it('skips the collision on the RECONCILE path too, not only on first seed', () => {
    // Provision first WITHOUT any project-scope servers: the dir now exists,
    // so every later call takes the reconcile (gap-fill) branch -- the exact
    // branch the measured 12-hour outage came from (startup write-back).
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    expect(Object.keys(servers())).toEqual(['gmail'])

    // The agent then defines `cortex` at project scope with its own token,
    // and the router's shared config later grows a same-named entry.
    writeFileSync(
      join(SANDBOX, 'agents', AGENT, '.mcp.json'),
      JSON.stringify({ mcpServers: { cortex: { url: 'https://cortex.example/mcp', headers: { Authorization: 'Bearer agent-own-token' } } } }),
    )
    writeShared({
      gmail: { command: 'npx', args: ['gmail-mcp'] },
      cortex: { url: 'https://cortex.example/mcp', headers: { Authorization: 'Bearer router-token' } },
      'google-drive': { command: 'npx', args: ['gdrive-mcp'] },
    })

    ensureIsolatedChannelConfigDir(AGENT, 'telegram')

    // The genuine gap arrives, the collision does not.
    expect(servers().cortex).toBeUndefined()
    expect(Object.keys(servers()).sort()).toEqual(['gmail', 'google-drive'])
  })

  it('still gap-fills when the agent has no readable .mcp.json', () => {
    // No .mcp.json at all: nothing can collide, so every shared server is a gap.
    writeShared({ gmail: { command: 'npx', args: ['gmail-mcp'] }, extra: { command: 'x' } })
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    expect(Object.keys(servers()).sort()).toEqual(['extra', 'gmail'])

    // An unparseable one must behave the same way, not block the roll-out.
    writeFileSync(join(SANDBOX, 'agents', AGENT, '.mcp.json'), '{ this is not json')
    writeShared({ gmail: { command: 'npx', args: ['gmail-mcp'] }, extra: { command: 'x' }, third: { command: 'y' } })
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    expect(Object.keys(servers()).sort()).toEqual(['extra', 'gmail', 'third'])
  })

  it('leaves no staging file behind (atomic write)', () => {
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    writeShared({ gmail: { command: 'npx', args: ['gmail-mcp'] }, extra: { command: 'x' } })
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')

    const stray = readdirSync(join(SANDBOX, 'agents', AGENT, '.claude-config'))
      .filter((f) => f.includes('.tmp-'))
    expect(stray).toEqual([])
  })

  // PLUGINCODEWRITE1104 (Samu 68214): a config-dir link redirected elsewhere (by a tool call or a script) is put
  // back at the next spawn; before, any symlink was accepted as is.
  it('re-points a redirected plugins/cache and skills link at the next provisioning', () => {
    const shared = join(SANDBOX, 'home', '.claude')
    mkdirSync(join(shared, 'plugins', 'cache'), { recursive: true })
    mkdirSync(join(shared, 'skills'), { recursive: true })
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    const cfg = join(SANDBOX, 'agents', AGENT, '.claude-config')
    const cacheLink = join(cfg, 'plugins', 'cache')
    const skillsLink = join(cfg, 'skills')
    expect(readlinkSync(cacheLink)).toBe(join(shared, 'plugins', 'cache'))
    expect(readlinkSync(skillsLink)).toBe(join(shared, 'skills'))
    const evil = join(SANDBOX, 'evil')
    mkdirSync(evil, { recursive: true })
    unlinkSync(cacheLink); symlinkSync(evil, cacheLink)
    unlinkSync(skillsLink); symlinkSync(evil, skillsLink)
    ensureIsolatedChannelConfigDir(AGENT, 'telegram')
    expect(readlinkSync(cacheLink)).toBe(join(shared, 'plugins', 'cache'))
    expect(readlinkSync(skillsLink)).toBe(join(shared, 'skills'))
  })
})
