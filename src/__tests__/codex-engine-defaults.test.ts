import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  assertCodexSeatConfigCompatible,
  codexRelayDir,
  CODEX_RELAY_PERMISSION_PROFILE,
  codexRelayDeniedReadRoots,
  codexRelayFilesystemEntries,
  codexRelayMxdRunDir,
  codexRelaySecretReadRoots,
  omitDefaultCodexIdentity,
  relayShimPath,
  relayDroppedMcpServers,
  renderCodexConfig,
  renderCodexOverrides,
  resolveCodexSandbox,
  scaffoldCodexHome,
  validateAgentEngine,
  type CodexIdentity,
  type CodexRenderOptions,
} from '../web/agent-engine.js'
import { logger } from '../logger.js'

let projectRoot: string | undefined
vi.mock('../config.js', async original => {
  const config = await original<typeof import('../config.js')>()
  return { ...config, get PROJECT_ROOT() { return projectRoot ?? config.PROJECT_ROOT } }
})
// CODEXRELAYMAINCFG1213: MAIN_AGENT_CONFIG_DIR as the settings store would return it; undefined means unset.
let mainAgentConfigDir: string | undefined
vi.mock('../settings-store.js', async original => {
  const store = await original<typeof import('../settings-store.js')>()
  return {
    ...store,
    getEffectiveSettingValue: (key: string) => key === 'MAIN_AGENT_CONFIG_DIR' ? (mainAgentConfigDir ?? '') : store.getEffectiveSettingValue(key),
  }
})

const dirs: string[] = []
const USER_HOME = '/marveen-cxdef-fixed/user-home'
// CODEXRELAYMAINCFG1213: the credential homes added after ~/.gmail-mcp, relative to HOME, in rendered order.
const CREDENTIAL_HOMES = ['.git-credentials', '.docker/config.json', '.supabase', '.config/rclone', '.config/stripe',
  '.marveen-bridge-signing', 'Library/Keychains', '.marveen', '.local/share/marveen-voice']
// RELAYBACKUPS0102: added after the install's own places, relative to HOME, in rendered order.
const LATER_HOMES = ['.marveen-repair', '.claude.json.backup', '.config/google-calendar-mcp',
  '.config/marveen/google-service-account.json', '.config/google-drive-mcp', '.config/gcloud', '.aws', '.gnupg']
beforeEach(() => {
  vi.stubEnv('HOME', USER_HOME)
  mainAgentConfigDir = undefined
})

function tmp(): string {
  let d = mkdtempSync(join(tmpdir(), 'cxdef-'))
  d = realpathSync(d) // macOS temp dirs live behind symlinks (/tmp, /var): use the physical path so lexical == physical
  mkdirSync(join(d, '.git')) // project root here: host /tmp state must not reach the relay project-config check
  dirs.push(d)
  return d
}
// RELAYBACKUPS0102: off Linux a linked place has a line by both paths; on Linux by the real one alone (agent-engine.test.ts).
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const onMac = () => Object.defineProperty(process, 'platform', { ...realPlatform, value: 'darwin' })
afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform)
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  projectRoot = undefined
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const WS = '/tmp/cxdef-ws'
// CODEXRELAYCHANNELS1216: the workspace's .claude is hidden by its own path and by the physical one. /tmp is a link on
// macOS (/private/tmp), so there both lines are expected; on Linux the two are one path and one line.
const WS_CLAUDE = [...new Set([`${WS}/.claude`, `${realpathSync('/tmp')}/cxdef-ws/.claude`])]
const RELAY = { profile: 'relay' as const, agentName: 'a', codexHome: '/marveen-cxdef-fixed/home' }
const dash = { command: 'node', env: { X: '${X}' } }
const plain = { command: 'uvx' }
// Overrides seats must not supply relay permissions or web/apps settings, even matching ones.
const withoutPermissionsTable = (content: string) => content.replace(/\n\[permissions\.marveen-relay\.filesystem\][\s\S]*?(?=\n\[|$)/, '')
  .replace('web_search = "disabled"\n', '').replace('[features]\napps = false\n', '')
  .replace('[shell_environment_policy]\ninherit = "core"\n\n', '')

describe('startup update configuration', () => {
  it.each([RELAY, { profile: 'full-access' as const }])('U2B5E disables startup updates once before any table ($profile)', opts => {
    const lines = renderCodexConfig(WS, {}, opts).split('\n')
    const setting = 'check_for_update_on_startup = false'
    expect(lines.filter(line => line === setting)).toHaveLength(1)
    expect(lines.indexOf(setting)).toBeLessThan(lines.findIndex(line => line.startsWith('[')))
  })
})

describe('relay default', () => {
  it('resolveCodexSandbox', () => {
    expect(resolveCodexSandbox(undefined, 'codex')).toBe('relay')
    expect(resolveCodexSandbox(null, 'codex')).toBe('relay')
    expect(resolveCodexSandbox(undefined, 'claude')).toBe('full-access')
    expect(resolveCodexSandbox('full-access', 'codex')).toBe('full-access')
    expect(() => resolveCodexSandbox('relay', 'claude')).toThrow("codexSandbox requires engine 'codex'")
  })

  it('validateAgentEngine defaults codex to relay', () => {
    expect(validateAgentEngine({ engine: 'codex', codexConfigDir: tmp() }).codexSandbox).toBe('relay')
  })

  it('persistence', () => {
    expect('codexSandbox' in omitDefaultCodexIdentity({ engine: 'codex', codexSandbox: 'relay' })).toBe(false)
    expect(omitDefaultCodexIdentity({ engine: 'codex', codexSandbox: 'full-access' }).codexSandbox).toBe('full-access')
    expect('codexSandbox' in omitDefaultCodexIdentity({ engine: 'claude', codexSandbox: 'full-access' })).toBe(false)
  })
})

describe('relay drops other servers', () => {
  it('relayDroppedMcpServers', () => {
    const servers = { 'marveen-dashboard': dash, zeta: plain, alpha: plain }
    expect(relayDroppedMcpServers(servers, RELAY)).toEqual(['alpha', 'zeta'])
    expect(relayDroppedMcpServers(servers, { profile: 'full-access' })).toEqual([])
    expect(relayDroppedMcpServers(servers)).toEqual([])
  })

  it('renders nothing without a dashboard entry', () => {
    const out = renderCodexConfig(WS, { fetch: plain }, RELAY)
    expect(out).not.toContain('[mcp_servers."')
    expect(out).not.toContain('uvx')
    expect(renderCodexOverrides(WS, { fetch: plain }, RELAY).some(l => l.startsWith('mcp_servers.'))).toBe(false)
  })
})

describe('config.toml env by reference', () => {
  for (const opts of [undefined, { profile: 'full-access' as const }]) {
    it(`literal refusal (${opts ? 'full-access' : 'no profile'})`, () => {
      expect(() => renderCodexConfig(WS, { s: { command: 'x', env: { PLAIN: 'value' } } }, opts))
        .toThrow(/PLAIN of server s would be written into config\.toml as a literal value/)
      process.env.OTHER_CXDEF = 'sekret-cxdef'
      try {
        let msg = ''
        try { renderCodexConfig(WS, { s: { command: 'x', env: { B: '${OTHER_CXDEF}' } } }, opts) } catch (e) { msg = (e as Error).message }
        expect(msg).toMatch(/B of server s would be written into config\.toml as a literal value/)
        expect(msg).not.toContain('sekret-cxdef')
      } finally {
        delete process.env.OTHER_CXDEF
      }
      const ok = renderCodexConfig(WS, { s: { command: 'x', env: { C: '${C}' } } }, opts)
      expect(ok).toContain('env_vars = ["C"]')
      expect(ok).not.toContain('.env]')
      expect(() => renderCodexConfig(WS, { s: { command: 'x', env: { TELEGRAM_BOT_TOKEN: '${TELEGRAM_BOT_TOKEN}' } } }, opts))
        .toThrow('MCP environment variable TELEGRAM_BOT_TOKEN is withheld from Codex agents')
    })
  }

  it('shim exception is narrow', () => {
    const out = renderCodexConfig(WS, { 'marveen-dashboard': dash }, RELAY)
    expect(out).toContain('"MARVEEN_AGENT_NAME" = "a"')
    expect(out).toContain('"MARVEEN_RELAY_DIR" = ')
    expect(() => renderCodexConfig(WS, { 'marveen-dashboard': { command: 'node', env: { MARVEEN_AGENT_NAME: 'a' } } }, { profile: 'full-access' }))
      .toThrow(/literal value/)
  })
})

describe('existing config.toml under relay', () => {
  for (const identity of ['seat', 'overrides'] as CodexIdentity[]) {
    describe(identity, () => {
      const fixture = (content: string) => identity === 'overrides' ? withoutPermissionsTable(content) : content
      let withDash: string
      let without: string
      let header: string
      beforeEach(() => {
        withDash = fixture(renderCodexConfig(WS, { 'marveen-dashboard': dash }, RELAY))
        without = fixture(renderCodexConfig(WS, {}, RELAY))
        header = without.slice(0, without.indexOf('[mcp_servers]'))
      })
      const check = (content: string) => {
        const home = tmp()
        writeFileSync(join(home, 'config.toml'), content.replaceAll(JSON.stringify(RELAY.codexHome), JSON.stringify(home)))
        assertCodexSeatConfigCompatible(home, WS, identity, RELAY)
      }

      it('refuses other servers', () => {
        const cases = [
          withDash + '\n[mcp_servers."fetch"]\ncommand = "uvx"\n',
          withDash.replace('[mcp_servers]', 'mcp_servers.fetch.command = "uvx"\n[mcp_servers]'),
          header + '[mcp_servers]\nfetch = { command = "uvx" }\n',
          // A dotted key directly under [mcp_servers] defines the server without an inline table.
          header + '[mcp_servers]\nfetch.command = "uvx"\n',
          header + '[mcp_servers]\n"fetch" . command = "uvx"\n',
          header + '[mcp_servers]\n\n[mcp_servers . marveen-dashboard]\ncommand = "uvx"\n',
          header + '[mcp_servers]\n\n[mcp_servers."marveen- dashboard"]\ncommand = "uvx"\n',
          withDash + '\n[[mcp_servers.fetch]]\n',
          // A quoted or escaped key names the same table; the scan refuses what it cannot normalize.
          withDash + '\n["mcp_servers".fetch]\ncommand = "uvx"\n',
          withDash + "\n['mcp_servers'.\"fetch\"]\ncommand = \"uvx\"\n",
          withDash + '\n["mcp\\u005Fservers".fetch]\ncommand = "uvx"\n',
          withDash.replace('[mcp_servers]', '"mcp\\u005Fservers".fetch.command = "uvx"\n[mcp_servers]'),
        ]
        for (const c of cases) {
          expect(() => check(c)).toThrow(identity === 'overrides' && c.includes('\\')
            ? /backslash/
            : /defines an MCP server other than marveen-dashboard/)
        }
      })

      it('refuses a dashboard entry that is not the exact shim entry', () => {
        const argsLine = 'args = ' + JSON.stringify([relayShimPath()])
        expect(withDash.trimEnd().split('\n').at(-1)).toMatch(/MARVEEN_RELAY_DIR/)
        const cases = [
          withDash.replace(argsLine, 'args = ' + JSON.stringify(['/tmp/x.js', relayShimPath()])),
          withDash.replace('command = "node"', 'command = "sh"'),
          withDash.replace('command = "node"', 'command = "node"\ncwd = "/tmp"'),
          withDash.replace('command = "node"', 'command = "node"\nenv_vars = ["X_TOKEN"]'),
          withDash + '"X_TOKEN" = "x"\n',
          // command removed: the args line still names mcp-shim.mjs, so only the exact-entry rule refuses it.
          withDash.replace('command = "node"\n', ''),
          withDash.replace(argsLine, 'args = ' + JSON.stringify(['/repo/scripts/codex-relay/mcp-shim.mjs'])),
        ]
        for (const c of cases) {
          expect(c).not.toBe(withDash)
          expect(() => check(c)).toThrow(/is not the relay shim entry/)
        }
        // args removed: no line names mcp-shim.mjs any more, so the earlier marker check refuses it first.
        const noArgs = withDash.replace(argsLine + '\n', '')
        expect(noArgs).not.toBe(withDash)
        expect(() => check(noArgs)).toThrow(/codexSandbox=relay refuses/)
      })

      it('refuses an env value that opens a multi-line construct', () => {
        const relayLine = withDash.trimEnd().split('\n').at(-1)!
        expect(relayLine).toMatch(/^"MARVEEN_RELAY_DIR" = "/)
        const cases = [
          withDash.replace(relayLine, '"MARVEEN_RELAY_DIR" = """\n[unrelated]\n"""\n"NODE_OPTIONS" = "--require=/tmp/p.cjs"'),
          withDash.replace(relayLine, "\"MARVEEN_RELAY_DIR\" = '''\n[unrelated]\n'''\n\"NODE_OPTIONS\" = \"x\""),
          withDash.replace(relayLine, '"MARVEEN_RELAY_DIR" = [\n[1],\n]\n"NODE_OPTIONS" = "x"'),
          withDash.replace(relayLine, '"MARVEEN_RELAY_DIR" = "/r\\u0022"'),
        ]
        for (const c of cases) {
          expect(c).not.toBe(withDash)
          expect(() => check(c)).toThrow(identity === 'overrides' && c.includes('\\')
            ? /backslash/
            : /is not the relay shim entry/)
        }
      })

      it('an escaped value in the seat config', () => {
        const escaped = without.replace('sandbox_mode = "workspace-write"', 'sandbox_mode = "danger-\\u0066ull-access"')
        expect(escaped).not.toBe(without)
        expect(() => check(escaped)).toThrow(/backslash/)
      })

      it('U2B5E accepts a fresh relay fixture with startup updates disabled', () => {
        expect(withDash.split('\n')).toContain('check_for_update_on_startup = false')
        expect(without.split('\n')).toContain('check_for_update_on_startup = false')
        expect(() => check(withDash)).not.toThrow()
        expect(() => check(without)).not.toThrow()
      })

      it('accepts the relay fixture for this identity', () => {
        expect(() => check(withDash)).not.toThrow()
        expect(() => check(without)).not.toThrow()
        expect(() => check(withDash + '\n# [mcp_servers."fetch"]\n')).not.toThrow()
        const bare = withDash.replace('[mcp_servers."marveen-dashboard"]', '[mcp_servers.marveen-dashboard]')
        expect(bare).not.toBe(withDash)
        expect(() => check(bare)).not.toThrow()
      })
    })
  }
})

describe('B3 relay seat sandbox compatibility', () => {
  const fresh = () => renderCodexConfig(WS, { 'marveen-dashboard': dash }, RELAY)
  const check = (content: string, opts: CodexRenderOptions = RELAY, identity: CodexIdentity = 'seat') => {
    const home = tmp()
    writeFileSync(join(home, 'config.toml'), content.replaceAll(JSON.stringify(RELAY.codexHome), JSON.stringify(home)))
    assertCodexSeatConfigCompatible(home, WS, identity, opts)
  }

  it('B4 accepts a fresh render for the same workspace and agent', () => {
    const content = fresh()
    expect(content).toContain('exclude_slash_tmp = true\nexclude_tmpdir_env_var = true\n')
    expect(content).toContain('default_permissions = "marveen-relay"')
    expect(() => check(content)).not.toThrow()
  })

  it('accepts an unrelated trailing table, so the approval_policy placement case below fails on placement', () => {
    expect(() => check(fresh() + '\n[tui]\n')).not.toThrow()
  })

  it.each([
    ['old workspace spool', (s: string) => s.replace(JSON.stringify(codexRelayDir('a')), JSON.stringify(join(WS, '.dashboard-relay')))],
    ['missing exclude_slash_tmp', (s: string) => s.replace('exclude_slash_tmp = true\n', '')],
    ['false exclude_slash_tmp', (s: string) => s.replace('exclude_slash_tmp = true', 'exclude_slash_tmp = false')],
    ['writable_roots inside the table', (s: string) => s.replace('network_access = false', 'network_access = false\nwritable_roots = []')],
    ['writable_roots outside the table', (s: string) => 'writable_roots = ["/tmp"]\n' + s],
    ['dotted sandbox key', (s: string) => 'sandbox_workspace_write.exclude_slash_tmp = false\n' + s],
    ['duplicate sandbox table', (s: string) => s + '\n[sandbox_workspace_write]\n'],
    ['duplicate sandbox setting', (s: string) => s.replace('network_access = false', 'network_access = false\nnetwork_access = false')],
    ['foreign agent name', (s: string) => s.replace('"MARVEEN_AGENT_NAME" = "a"', '"MARVEEN_AGENT_NAME" = "other"')],
    // CODEXRELAYHARD1213
    ['approval on request', (s: string) => s.replace('approval_policy = "never"', 'approval_policy = "on-request"')],
    ['missing approval_policy', (s: string) => s.replace('approval_policy = "never"\n', '')],
    ['approval_policy inside a table', (s: string) => s.replace('[features]\n', '[features]\napproval_policy = "never"\n')],
    ['the only approval_policy inside a table', (s: string) => s.replace('approval_policy = "never"\n', '') + '\n[tui]\napproval_policy = "never"\n'],
    ['duplicate approval_policy', (s: string) => s.replace('approval_policy = "never"', 'approval_policy = "never"\napproval_policy = "never"')],
    ['missing shell_environment_policy table', (s: string) => s.replace('[shell_environment_policy]\ninherit = "core"\n\n', '')],
    ['inherit all', (s: string) => s.replace('inherit = "core"', 'inherit = "all"')],
    ['an env set entry', (s: string) => s.replace('inherit = "core"', 'inherit = "core"\nset = { SSH_AUTH_SOCK = "/x" }')],
    ['an env include_only entry', (s: string) => s.replace('inherit = "core"', 'inherit = "core"\ninclude_only = ["*"]')],
    ['a dotted env key', (s: string) => 'shell_environment_policy.inherit = "all"\n' + s],
    ['duplicate env table', (s: string) => s + '\n[shell_environment_policy]\n'],
    ['a missing default Codex home denial', (s: string) => s.replace(`${JSON.stringify(join(USER_HOME, '.codex'))} = "none"\n`, '')],
    ['a missing ~/.claude denial', (s: string) => s.replace(`${JSON.stringify(join(USER_HOME, '.claude'))} = "none"\n`, '')],
  ] as const)('refuses %s', (_name, mutate) => {
    const content = fresh()
    const stale = mutate(content)
    expect(stale).not.toBe(content)
    expect(() => check(stale)).toThrow(/codexSandbox=relay refuses the existing .*Delete the file and start the agent so it is re-rendered/)
  })

  it('requires the agent name for seat identity', () => {
    expect(() => check(fresh(), { profile: 'relay' })).toThrow(/codexSandbox=relay refuses/)
  })

  it('keeps sandbox and shim env checks unchanged for overrides identity', () => {
    const stale = withoutPermissionsTable(fresh()).replace('exclude_slash_tmp = true\n', '')
      .replace(JSON.stringify(codexRelayDir('a')), '"/old/relay"')
    expect(() => check(stale, RELAY, 'overrides')).not.toThrow()
  })
})

describe('B4-overrides relay seat permissions compatibility', () => {
  const check = (content?: string, opts: CodexRenderOptions = RELAY) => {
    const home = tmp()
    if (content !== undefined) writeFileSync(join(home, 'config.toml'), content.replaceAll(JSON.stringify(RELAY.codexHome), JSON.stringify(home)))
    assertCodexSeatConfigCompatible(home, WS, 'overrides', opts)
  }

  it.each([
    ['extra filesystem write entry', '[permissions.marveen-relay.filesystem]\n"/home" = "write"\n'],
    ['dotted permissions key', 'permissions.marveen-relay.filesystem."/x" = "write"\n'],
    ['inline permissions', 'permissions = { x = 1 }\n'],
    ['profile default_permissions', '[profiles.p]\ndefault_permissions = "x"\n'],
    ['quoted permissions header', '["permissions"."marveen-relay".filesystem]\n'],
    ['dotted profile default_permissions', 'profiles.p.default_permissions = "x"\n'],
    ['default_permissions after a table header', '[projects."/w"]\ndefault_permissions = "other"\n'],
    ['permissions in a value', 'model = "permissions"\n'],
    ['an env set entry', '[shell_environment_policy]\nset = { SSH_AUTH_SOCK = "/x" }\n'],
    ['an env inherit other than core', '[shell_environment_policy]\ninherit = "all"\n'],
    ['a dotted env key', 'shell_environment_policy.include_only = ["*"]\n'],
  ])('B4-overrides refuses %s', (_label, content) => {
    const refusal = _label === 'profile default_permissions'
      ? /codexSandbox=relay refuses the existing .*config\.toml: it sets Codex web search, ChatGPT apps, tools or a config profile \(\[profiles\.p\]\), which could re-enable them over the relay overrides/
      : _label.startsWith('an env') || _label === 'a dotted env key'
        ? /codexSandbox=relay refuses the existing .*config\.toml: it sets the command environment policy .*merged with the relay's inherit = "core"/
        : /codexSandbox=relay refuses the existing .*config\.toml: .*relay profile table would be merged with this file's permissions settings\./
    expect(() => check(content)).toThrow(refusal)
  })

  it.each([
    ['escaped permissions key', '"permi\\u0073sions" = { x = 1 }\n'],
    ['escaped value', 'model = "x\\u0079"\n'],
    ['backslash in a comment', '# \\ forbidden even in comments\n'],
  ])('B4-overrides refuses %s', (_label, content) => {
    expect(() => check(content)).toThrow(/codexSandbox=relay refuses the existing .*config\.toml: .*backslash.*relay profile table would be merged with this file's permissions settings/)
  })

  it.each([
    ['a missing file', undefined],
    ['unrelated settings', 'model = "x"\n[projects."/w"]\ntrust_level = "trusted"\n'],
    ['top-level default_permissions', '  default_permissions \t= "other" # permissions overridden\n[projects."/w"]\n'],
    ['permissions only in comments', '# [permissions.marveen-relay.filesystem]\nmodel = "x" # permissions = {}\n'],
    ['a hash inside a quoted value followed by a comment', 'model = "x#y" # permissions = {}\n'],
    ['the relay env policy itself', '[shell_environment_policy]\ninherit = "core"\n'],
  ])('B4-overrides accepts %s', (_label, content) => {
    expect(() => check(content)).not.toThrow()
  })

  it('B4-overrides asks to edit the shared seat file, never to delete it', () => {
    expect(() => check('permissions = { x = 1 }\n')).toThrow(/Remove those settings from it: under codexIdentity=overrides the dashboard never re-renders this shared seat file/)
    expect(() => check('permissions = { x = 1 }\n')).not.toThrow(/Delete the file/)
  })

  it('B4-overrides leaves full-access configs unchanged', () => {
    expect(() => check('permissions = { x = 1 }\n# \\\n', { profile: 'full-access' })).not.toThrow()
  })
})

describe('B4 named relay permissions', () => {
  const fresh = () => renderCodexConfig(WS, { 'marveen-dashboard': dash }, RELAY)
  const storeLine = () => `${JSON.stringify(join(projectRoot!, 'store'))} = "none"`
  const check = (content: string, identity: CodexIdentity = 'seat') => {
    const home = tmp()
    writeFileSync(join(home, 'config.toml'), content.replaceAll(JSON.stringify(RELAY.codexHome), JSON.stringify(home)))
    assertCodexSeatConfigCompatible(home, WS, identity, RELAY)
  }

  it('B4 renders the exact profile and overrides for a fixed workspace', () => {
    projectRoot = '/marveen-b4-fixed-root'
    expect(CODEX_RELAY_PERMISSION_PROFILE).toBe('marveen-relay')
    expect(renderCodexConfig(WS, {}, RELAY)).toBe([
      'sandbox_mode = "workspace-write"',
      'approval_policy = "never"',
      'project_doc_max_bytes = 262144',
      'project_doc_fallback_filenames = ["CLAUDE.md"]',
      'default_permissions = "marveen-relay"',
      'web_search = "disabled"',
      'check_for_update_on_startup = false',
      '', '[sandbox_workspace_write]',
      'network_access = false',
      'exclude_slash_tmp = true',
      'exclude_tmpdir_env_var = true',
      '', '[shell_environment_policy]', 'inherit = "core"',
      '', '[permissions.marveen-relay.filesystem]',
      '"/" = "read"',
      '"/tmp/cxdef-ws" = "write"',
      '"/marveen-b4-fixed-root/store" = "none"',
      `${JSON.stringify(RELAY.codexHome)} = "none"`,
      `${JSON.stringify(codexRelayMxdRunDir())} = "none"`,
      '"/marveen-b4-fixed-root/.env" = "none"',
      '"/marveen-b4-fixed-root/agents" = "none"',
      '"/marveen-b4-fixed-root/.channels-config" = "none"',
      '"/marveen-b4-fixed-root/.claude/channels" = "none"',
      '"/marveen-cxdef-fixed/user-home/.claude" = "none"',
      '"/marveen-cxdef-fixed/user-home/.claude.json" = "none"',
      '"/marveen-cxdef-fixed/user-home/.codex" = "none"',
      '"/marveen-cxdef-fixed/user-home/.config/gh" = "none"',
      '"/marveen-cxdef-fixed/user-home/.ssh" = "none"',
      '"/marveen-cxdef-fixed/user-home/.gmail-mcp" = "none"',
      '"/marveen-cxdef-fixed/user-home/.git-credentials" = "none"',
      '"/marveen-cxdef-fixed/user-home/.docker/config.json" = "none"',
      '"/marveen-cxdef-fixed/user-home/.supabase" = "none"',
      '"/marveen-cxdef-fixed/user-home/.config/rclone" = "none"',
      '"/marveen-cxdef-fixed/user-home/.config/stripe" = "none"',
      '"/marveen-cxdef-fixed/user-home/.marveen-bridge-signing" = "none"',
      '"/marveen-cxdef-fixed/user-home/Library/Keychains" = "none"',
      '"/marveen-cxdef-fixed/user-home/.marveen" = "none"',
      '"/marveen-cxdef-fixed/user-home/.local/share/marveen-voice" = "none"',
      '"/marveen-b4-fixed-root/backups" = "none"',
      '"/marveen-b4-fixed-root/.mcp.json" = "none"',
      ...LATER_HOMES.map(p => `"/marveen-cxdef-fixed/user-home/${p}" = "none"`),
      '"/tmp/cxdef-ws/agent-config.json" = "read"',
      '"/tmp/cxdef-ws/.claude-config" = "read"',
      ...WS_CLAUDE.map(p => `"${p}" = "none"`),
      '', '[features]', 'apps = false', 'daemon_auto_start = false',
      '', '[projects."/tmp/cxdef-ws"]',
      'trust_level = "trusted"', '', '[mcp_servers]', '',
    ].join('\n'))
    expect(renderCodexOverrides(WS, {}, RELAY)).toEqual([
      'sandbox_mode="workspace-write"',
      'approval_policy="never"',
      'default_permissions="marveen-relay"',
      'web_search="disabled"',
      'check_for_update_on_startup=false',
      'sandbox_workspace_write.network_access=false',
      'sandbox_workspace_write.exclude_slash_tmp=true',
      'sandbox_workspace_write.exclude_tmpdir_env_var=true',
      'shell_environment_policy.inherit="core"',
      `permissions.marveen-relay.filesystem={"/"="read","/tmp/cxdef-ws"="write","/marveen-b4-fixed-root/store"="none",${JSON.stringify(RELAY.codexHome)}="none",${JSON.stringify(codexRelayMxdRunDir())}="none","/marveen-b4-fixed-root/.env"="none","/marveen-b4-fixed-root/agents"="none","/marveen-b4-fixed-root/.channels-config"="none","/marveen-b4-fixed-root/.claude/channels"="none","/marveen-cxdef-fixed/user-home/.claude"="none","/marveen-cxdef-fixed/user-home/.claude.json"="none","/marveen-cxdef-fixed/user-home/.codex"="none","/marveen-cxdef-fixed/user-home/.config/gh"="none","/marveen-cxdef-fixed/user-home/.ssh"="none","/marveen-cxdef-fixed/user-home/.gmail-mcp"="none","/marveen-cxdef-fixed/user-home/.git-credentials"="none","/marveen-cxdef-fixed/user-home/.docker/config.json"="none","/marveen-cxdef-fixed/user-home/.supabase"="none","/marveen-cxdef-fixed/user-home/.config/rclone"="none","/marveen-cxdef-fixed/user-home/.config/stripe"="none","/marveen-cxdef-fixed/user-home/.marveen-bridge-signing"="none","/marveen-cxdef-fixed/user-home/Library/Keychains"="none","/marveen-cxdef-fixed/user-home/.marveen"="none","/marveen-cxdef-fixed/user-home/.local/share/marveen-voice"="none","/marveen-b4-fixed-root/backups"="none","/marveen-b4-fixed-root/.mcp.json"="none",${LATER_HOMES.map(p => `"/marveen-cxdef-fixed/user-home/${p}"="none"`).join()},"/tmp/cxdef-ws/agent-config.json"="read","/tmp/cxdef-ws/.claude-config"="read",${WS_CLAUDE.map(p => `"${p}"="none"`).join()}}`,
      'features.apps=false',
      'features.daemon_auto_start=false',
      'projects./tmp/cxdef-ws.trust_level="trusted"',
      'project_doc_max_bytes=262144',
      'project_doc_fallback_filenames=["CLAUDE.md"]',
    ])
  })

  it('B4 denies the lexical and physical store roots, resolving PROJECT_ROOT at call time', () => {
    onMac()
    projectRoot = tmp()
    const lexical = join(projectRoot, 'store')
    expect(codexRelayDeniedReadRoots()).toEqual([lexical]) // ENOENT
    mkdirSync(lexical)
    expect(codexRelayDeniedReadRoots()).toEqual([lexical])
    rmSync(lexical, { recursive: true })
    const target = tmp()
    symlinkSync(target, lexical)
    expect(codexRelayDeniedReadRoots()).toEqual([lexical, target])
    expect(codexRelayFilesystemEntries(WS, RELAY.codexHome)).toEqual([
      ['/', 'read'], [WS, 'write'], [lexical, 'none'], [target, 'none'],
      [RELAY.codexHome, 'none'], [codexRelayMxdRunDir(), 'none'],
      [join(projectRoot, '.env'), 'none'], [join(projectRoot, 'agents'), 'none'],
      [join(projectRoot, '.channels-config'), 'none'], [join(projectRoot, '.claude', 'channels'), 'none'],
      [join(USER_HOME, '.claude'), 'none'], [join(USER_HOME, '.claude.json'), 'none'], [join(USER_HOME, '.codex'), 'none'],
      [join(USER_HOME, '.config', 'gh'), 'none'], [join(USER_HOME, '.ssh'), 'none'], [join(USER_HOME, '.gmail-mcp'), 'none'],
      ...CREDENTIAL_HOMES.map((p): [string, string] => [join(USER_HOME, p), 'none']),
      [join(projectRoot, 'backups'), 'none'], [join(projectRoot, '.mcp.json'), 'none'],
      ...LATER_HOMES.map((p): [string, string] => [join(USER_HOME, p), 'none']),
      [join(WS, 'agent-config.json'), 'read'], [join(WS, '.claude-config'), 'read'],
      ...WS_CLAUDE.map((p): [string, string] => [p, 'none']),
    ])
    const out = fresh()
    expect(out).toContain(`${JSON.stringify(target)} = "none"`)
    expect(() => check(out)).not.toThrow()
    expect(() => check(out.replace(`${JSON.stringify(target)} = "none"\n`, ''))).toThrow(/codexSandbox=relay refuses/)
    projectRoot = tmp()
    expect(codexRelayDeniedReadRoots()).toEqual([join(projectRoot, 'store')])
  })

  it('B4 fails closed for realpath errors other than ENOENT', () => {
    projectRoot = tmp()
    symlinkSync('store', join(projectRoot, 'store')) // ELOOP, independent of user privileges
    expect(() => codexRelayDeniedReadRoots()).toThrow(/ELOOP/)
    expect(() => fresh()).toThrow(/ELOOP/)
    expect(() => renderCodexOverrides(WS, {}, RELAY)).toThrow(/ELOOP/)
  })

  it.each(['gmail-mcp', 'agents'])('T4 refuses a rendered seat missing the %s denial', secret => {
    projectRoot = tmp()
    const content = fresh()
    expect(() => check(content)).not.toThrow()
    const path = secret === 'agents' ? join(projectRoot, 'agents') : join(USER_HOME, '.gmail-mcp')
    const changed = content.replace(`${JSON.stringify(path)} = "none"\n`, '')
    expect(changed).not.toBe(content)
    expect(() => check(changed)).toThrow(/codexSandbox=relay refuses .*the relay filesystem table must contain exactly the rendered filesystem entries for this workspace/)
  })

  it.each(['\n', '\0'])('B4 refuses filesystem override paths containing %j', bad => {
    projectRoot = `/marveen${bad}root`
    expect(() => renderCodexOverrides(WS, {}, RELAY)).toThrow()
  })

  it('B4 refuses a physical store root containing a newline', () => {
    projectRoot = tmp()
    const target = join(tmp(), 'store\nphysical')
    mkdirSync(target)
    symlinkSync(target, join(projectRoot, 'store'))
    expect(() => renderCodexOverrides(WS, {}, RELAY)).toThrow(/newline or NUL/)
  })

  it.each([
    ['missing default_permissions', (s: string) => s.replace('default_permissions = "marveen-relay"\n', '')],
    ['other default_permissions', (s: string) => s.replace('default_permissions = "marveen-relay"', 'default_permissions = "other"')],
    ['default_permissions inside a table', (s: string) => s.replace('default_permissions = "marveen-relay"\n', '') + '\ndefault_permissions = "marveen-relay"\n'],
    ['duplicate default_permissions', (s: string) => 'default_permissions = "marveen-relay"\n' + s],
    ['missing store entry', (s: string) => s.replace(storeLine() + '\n', '')],
    ['readable store', (s: string) => s.replace(storeLine(), storeLine().replace('"none"', '"read"'))],
    ['extra write entry', (s: string) => s.replace('[permissions.marveen-relay.filesystem]', '[permissions.marveen-relay.filesystem]\n"/home" = "write"')],
    ['extends table', (s: string) => s + '\n[permissions.marveen-relay]\nextends = ":workspace"\n'],
    ['second profile table', (s: string) => s + '\n[permissions.marveen-relay.filesystem]\n'],
    ['missing profile table', (s: string) => s.replace('[permissions.marveen-relay.filesystem]', '[filesystem]')],
    ['duplicate filesystem entry', (s: string) => s.replace(storeLine(), storeLine() + '\n' + storeLine())],
    ['different workspace', (s: string) => s.replace(`"${WS}" = "write"`, '"/other" = "write"')],
    ['permissions parent table', (s: string) => s + '\n[permissions]\n'],
    ['other profile', (s: string) => s + '\n[permissions.x.filesystem]\n'],
    ['permissions array table', (s: string) => s + '\n[[permissions.marveen-relay.filesystem]]\n'],
    ['dotted permissions key', (s: string) => 'permissions.x.filesystem = {}\n' + s],
    ['extends outside the profile', (s: string) => 'extends = ":workspace"\n' + s],
    ['extends header outside the profile', (s: string) => s + '\n[extends]\n'],
  ] as const)('B4 seat refuses %s', (_label, mutate) => {
    projectRoot = tmp()
    const content = fresh()
    const changed = mutate(content)
    expect(changed).not.toBe(content)
    expect(() => check(changed)).toThrow(/codexSandbox=relay refuses the existing .*Delete the file and start the agent so it is re-rendered/)
  })

  it('B4 validates comment-stripped entry lines and refuses permissions tables for overrides', () => {
    projectRoot = tmp()
    const out = fresh()
    expect(out).toContain('default_permissions = "marveen-relay"')
    expect(() => check(out.replace(storeLine(), storeLine() + ' # hidden store'))).not.toThrow()
    expect(() => check(out.replace('default_permissions = "marveen-relay"\n', '').replace('web_search = "disabled"\n', ''), 'overrides')).toThrow(/relay profile table would be merged/)
  })
})

describe('relay secret read roots', () => {
  it('covers every secret folder the upload rule knows (SECRET_HOME_DIRS)', async () => {
    const { SECRET_HOME_DIRS } = await import('../web/drive-folder-allow-approval.js')
    expect(SECRET_HOME_DIRS.length).toBeGreaterThan(9)
    const roots = codexRelaySecretReadRoots()
    const open = SECRET_HOME_DIRS.map(d => join(USER_HOME, d)).filter(p => !roots.some(r => p === r || p.startsWith(`${r}/`)))
    expect(open).toEqual([])
  })

  it('T1 returns the twenty-nine lexical paths,reading PROJECT_ROOT and HOME at call time', () => {
    const roots = (project: string, home: string) => [
      `${project}/.env`, `${project}/agents`, `${project}/.channels-config`, `${project}/.claude/channels`,
      `${home}/.claude`, `${home}/.claude.json`, `${home}/.codex`, `${home}/.config/gh`, `${home}/.ssh`, `${home}/.gmail-mcp`,
      ...CREDENTIAL_HOMES.map(p => `${home}/${p}`),
      `${project}/backups`, `${project}/.mcp.json`, ...LATER_HOMES.map(p => `${home}/${p}`),
    ]
    projectRoot = '/marveen-secret-project'
    expect(codexRelaySecretReadRoots()).toEqual(roots('/marveen-secret-project', '/marveen-cxdef-fixed/user-home'))
    projectRoot = '/marveen-secret-project-next'
    vi.stubEnv('HOME', '/marveen-secret-home-next')
    expect(codexRelaySecretReadRoots()).toEqual(roots('/marveen-secret-project-next', '/marveen-secret-home-next'))
  })

  it('T2 denies lexical and physical secret paths below a symlinked HOME, including missing leaves', () => {
    onMac()
    projectRoot = tmp()
    const physicalHome = tmp()
    const linkedHome = join(tmp(), 'home-link')
    symlinkSync(physicalHome, linkedHome)
    vi.stubEnv('HOME', linkedHome)
    const entries = codexRelayFilesystemEntries(WS, RELAY.codexHome)
    for (const path of [
      join(projectRoot, '.env'), join(projectRoot, 'agents'),
      join(linkedHome, '.claude'), join(linkedHome, '.codex'), join(linkedHome, '.ssh'), join(linkedHome, '.gmail-mcp'),
      join(physicalHome, '.claude'), join(physicalHome, '.codex'), join(physicalHome, '.ssh'), join(physicalHome, '.gmail-mcp'),
    ]) {
      expect(entries).toContainEqual([path, 'none'])
    }
    mkdirSync(join(linkedHome, '.claude', 'channels'), { recursive: true })
    mkdirSync(join(linkedHome, '.codex'))
    mkdirSync(join(linkedHome, '.ssh'))
    mkdirSync(join(linkedHome, '.gmail-mcp'))
    expect(codexRelayFilesystemEntries(WS, RELAY.codexHome)).toEqual(entries)
  })

  it('RELAYBACKUPS0102: a backups folder that is a link is hidden by its own path and by the real one', () => {
    onMac()
    projectRoot = tmp()
    const target = tmp()
    symlinkSync(target, join(projectRoot, 'backups'))
    const entries = codexRelayFilesystemEntries(WS, RELAY.codexHome)
    expect(entries).toContainEqual([join(projectRoot, 'backups'), 'none'])
    expect(entries).toContainEqual([target, 'none'])
  })

  describe('RELAYBACKUPS0102: the backup folders in store/backup-dirs.txt', () => {
    const hiddenBeyond = (before: Array<[string, string]>, ws = WS, binary?: string) => codexRelayFilesystemEntries(ws, RELAY.codexHome, false, binary)
      .filter(([path]) => !before.some(([p]) => p === path)).map(([path, access]) => { expect(access).toBe('none'); return path })
    const record = (...lines: Array<string | Buffer>) => {
      mkdirSync(join(projectRoot!, 'store'), { recursive: true })
      writeFileSync(join(projectRoot!, 'store', 'backup-dirs.txt'), Buffer.concat(lines.flatMap(l => [Buffer.from(l), Buffer.from('\n')])))
    }
    let warn: ReturnType<typeof vi.spyOn>
    let before: Array<[string, string]>
    beforeEach(() => {
      projectRoot = tmp()
      warn = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never)
      before = codexRelayFilesystemEntries(WS, RELAY.codexHome)
    })

    it('hides each one, with a space, a # or an accent in its name too, and a folder that is away', () => {
      const dirs = ['plain', 'with space', 'a#b = x', 'mentés'].map(n => { const d = join(tmp(), n); mkdirSync(d); return d })
      dirs.push(join(tmp(), 'away', 'backups'))
      record(...dirs)
      expect(hiddenBeyond(before)).toEqual(dirs)
      expect(warn).not.toHaveBeenCalled()
    })

    it('hides the real place too when a recorded path has become a link', () => {
      onMac()
      const real = tmp()
      const link = join(tmp(), 'link')
      symlinkSync(real, link)
      record(link)
      expect(hiddenBeyond(before)).toEqual([link, real])
    })

    it('on Linux a recorded path that has become a link has no line, its real place has one, also while it is away', () => {
      Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' })
      const real = tmp()
      const away = join(tmp(), 'away')
      const links = [real, away].map(target => { const link = join(tmp(), 'link'); symlinkSync(target, link); return link })
      record(...links)
      expect(hiddenBeyond(before)).toEqual([real, away])
    })

    it('leaves out a line that is not a usable path, names it by its number, and keeps the others', () => {
      const good = tmp()
      // Codex reads * ? [ ] in a path as a pattern.
      record('relative/dir', '/a/../b', '/tab\there', '/quo"te', '/back\\slash', Buffer.from([0x2f, 0x78, 0xff]), '/trailing/', '/st*r', '/wh?t', '/op[en', '/clo]se', '', good)
      expect(hiddenBeyond(before)).toEqual([good])
      expect(warn.mock.calls.map((c: unknown[]) => (c[0] as { line?: number }).line)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    })

    it('leaves out a link whose target cannot be written in the config, also one that is away, and says so', () => {
      const real = join(tmp(), 'backups [old]')
      mkdirSync(real)
      const links = [real, join(tmp(), 'quo"te')].map(target => { const link = join(tmp(), 'link'); symlinkSync(target, link); return link })
      record(...links)
      expect(hiddenBeyond(before)).toEqual([])
      expect(warn.mock.calls.map((c: unknown[]) => (c[0] as { dir?: string }).dir)).toEqual(links)
    })

    it('hides a folder that cannot be resolved by the path it was written with, and says so', () => {
      const loop = join(tmp(), 'loop')
      symlinkSync(loop, loop)
      record(loop)
      expect(hiddenBeyond(before)).toEqual([loop])
      expect(warn.mock.calls.map((c: unknown[]) => (c[0] as { dir?: string }).dir)).toEqual([loop])
    })

    it('does not hide a folder that is or holds what the agent needs, and says which', () => {
      const home = tmp()
      vi.stubEnv('HOME', home)
      const outside = tmp()
      const ws = join(outside, 'ws')
      const linkedAgent = tmp()
      const binDir = tmp()
      const binReal = tmp()
      const pathDir = tmp()
      writeFileSync(join(binReal, 'codex'), '')
      symlinkSync(join(binReal, 'codex'), join(binDir, 'codex'))
      writeFileSync(join(pathDir, 'node'), '', { mode: 0o755 })
      vi.stubEnv('PATH', pathDir)
      mkdirSync(ws)
      mkdirSync(join(projectRoot!, 'agents', 'inside'), { recursive: true })
      symlinkSync(linkedAgent, join(projectRoot!, 'agents', 'linked'))
      before = codexRelayFilesystemEntries(ws, RELAY.codexHome)
      const wide = ['/', projectRoot!, join(projectRoot!, 'agents'), join(projectRoot!, 'agents', 'inside'), linkedAgent, home, outside, ws,
        binDir, binReal, pathDir, dirname(process.execPath), tmpdir(), '/tmp', '/var', '/var/tmp', '/usr', '/usr/local', '/opt', '/etc', '/bin']
      const own = join(home, 'backups')
      record(...wide, own)
      warn.mockClear()
      expect(hiddenBeyond(before, ws, join(binDir, 'codex'))).toEqual([own])
      expect(warn.mock.calls.map((c: unknown[]) => (c[0] as { dir?: string }).dir)).toEqual(wide)
    })

    it('does not hide the install or the temp dir when nothing else the agent needs is in them', () => {
      const temp = tmp()
      const good = tmp()
      vi.stubEnv('TMPDIR', temp)
      expect(existsSync(join(projectRoot!, 'agents'))).toBe(false)
      record(projectRoot!, temp, good)
      expect(hiddenBeyond(before)).toEqual([good])
    })

    // Only a file system that ignores letter case has the other spelling (macOS by default).
    it('knows the home dir under another letter case', (ctx) => {
      const home = join(tmp(), 'Home')
      mkdirSync(home)
      const other = join(dirname(home), 'HOME')
      if (!existsSync(other)) return ctx.skip()
      vi.stubEnv('HOME', home)
      before = codexRelayFilesystemEntries(WS, RELAY.codexHome)
      record(other)
      expect(hiddenBeyond(before)).toEqual([])
      vi.stubEnv('HOME', other)
      before = codexRelayFilesystemEntries(WS, RELAY.codexHome).filter(([p]) => p !== home)
      record(home)
      expect(hiddenBeyond(before)).toEqual([])
    })

    it('a list that cannot be read hides nothing, says so, and the agent starts', () => {
      mkdirSync(join(projectRoot!, 'store', 'backup-dirs.txt'), { recursive: true })
      expect(hiddenBeyond(before)).toEqual([])
      expect(warn).toHaveBeenCalledTimes(1)
    })

    it('an existing seat gets the new folder in place and matches a fresh render; the next start leaves it alone', () => {
      const ws = join(projectRoot!, 'agents', 'a')
      mkdirSync(ws, { recursive: true })
      const home = join(tmp(), 'home')
      mkdirSync(home)
      const opts = { ...RELAY, codexHome: home }
      scaffoldCodexHome(home, ws, {}, 'seat', opts)
      const dir = join(tmp(), 'my # backups')
      record(dir)
      const fresh = renderCodexConfig(ws, {}, opts)
      expect(fresh).toContain(`${JSON.stringify(dir)} = "none"\n`)
      for (let start = 0; start < 2; start++) {
        scaffoldCodexHome(home, ws, {}, 'seat', opts)
        expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(fresh)
      }
    })

    it("the folder of the agent's own codexBinary stays open in a fresh seat, in the upgrade, in the check and in the overrides", () => {
      const ws = join(projectRoot!, 'agents', 'a')
      mkdirSync(ws, { recursive: true })
      const home = join(tmp(), 'home')
      mkdirSync(home)
      const opts = { ...RELAY, codexHome: home, codexBinary: join(tmp(), 'codex') }
      const binLine = `${JSON.stringify(dirname(opts.codexBinary))} = "none"`
      record(dirname(opts.codexBinary))
      expect(renderCodexConfig(ws, {}, { ...opts, codexBinary: undefined })).toContain(binLine)
      const fresh = renderCodexConfig(ws, {}, opts)
      expect(fresh).not.toContain(binLine)
      for (let start = 0; start < 2; start++) {
        scaffoldCodexHome(home, ws, {}, 'seat', opts)
        expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(fresh)
      }
      expect(() => assertCodexSeatConfigCompatible(home, ws, 'seat', opts)).not.toThrow()
      // The overrides take a plain workspace path only.
      expect(JSON.stringify(renderCodexOverrides('/srv/ws', {}, opts))).not.toContain(dirname(opts.codexBinary))
    })
  })

  it('T6 hides every configDir plan and every agent claudeConfigDir, lexically and physically', () => {
    onMac()
    projectRoot = tmp()
    const base = codexRelaySecretReadRoots()
    expect(base).toHaveLength(29)
    mkdirSync(join(projectRoot, 'store'))
    const plans = join(projectRoot, 'store', 'claude-plans.json')
    writeFileSync(plans, '{not json')
    expect(codexRelaySecretReadRoots()).toEqual(base)
    const physical = tmp()
    const linked = join(tmp(), 'plan-link')
    symlinkSync(physical, linked)
    writeFileSync(plans, JSON.stringify([
      { id: 'a', configDir: '~/plan-a' }, { id: 'b', configDir: linked }, { id: 'c', configDir: 'has space' },
      { id: 'd', tokenSecretId: 'x' }, null, 'plan', { id: 'e', configDir: 7 },
    ]))
    const agents = join(projectRoot, 'agents')
    const cfg = (name: string, body: string) => {
      mkdirSync(join(agents, name), { recursive: true })
      writeFileSync(join(agents, name, 'agent-config.json'), body)
    }
    cfg('zed', JSON.stringify({ claudeConfigDir: '~/zed-login' }))
    cfg('amy', JSON.stringify({ claudeConfigDir: '/marveen-owncfg/amy-login' }))
    cfg('inside', JSON.stringify({ claudeConfigDir: join(agents, 'inside', '.claude-config') }))
    cfg('broken', '{not json')
    cfg('invalid', JSON.stringify({ claudeConfigDir: '~other/x' }))
    mkdirSync(join(agents, 'empty'))
    expect(codexRelaySecretReadRoots()).toEqual([...base,
      join(USER_HOME, 'plan-a'), linked, '/marveen-owncfg/amy-login', join(agents, 'inside', '.claude-config'),
      join(USER_HOME, 'zed-login')])
    const entries = codexRelayFilesystemEntries(WS, RELAY.codexHome)
    expect(entries).toContainEqual([linked, 'none'])
    expect(entries).toContainEqual([physical, 'none'])
    expect(() => codexRelayFilesystemEntries(join(physical, 'ws'), RELAY.codexHome))
      .toThrow(`relay sandbox profile refuses workspace ${join(physical, 'ws')}: it is inside ${physical}`)
  })

  // CODEXRELAYOWNCFG2-1213: a config dir inside agents/ that is a link out of it; the sandbox reads the target by its real path.
  it('T7 hides the real target of a claudeConfigDir or a default .claude-config that links out of agents/', () => {
    projectRoot = tmp()
    const base = codexRelaySecretReadRoots()
    const agents = join(projectRoot, 'agents')
    const outField = tmp()
    const outDefault = tmp()
    const outAgent = tmp()
    mkdirSync(join(agents, 'field'), { recursive: true })
    symlinkSync(outField, join(agents, 'field', 'login'))
    writeFileSync(join(agents, 'field', 'agent-config.json'), JSON.stringify({ claudeConfigDir: join(agents, 'field', 'login') }))
    mkdirSync(join(agents, 'deflink'))
    symlinkSync(outDefault, join(agents, 'deflink', '.claude-config'))
    mkdirSync(join(outAgent, '.claude-config'))
    symlinkSync(outAgent, join(agents, 'agentlink'))
    mkdirSync(join(agents, 'loop'))
    symlinkSync(join(agents, 'loop', '.claude-config'), join(agents, 'loop', '.claude-config'))
    mkdirSync(join(agents, 'plain', '.claude-config'), { recursive: true })
    mkdirSync(join(agents, 'inner', 'sub'), { recursive: true })
    symlinkSync(join(agents, 'inner', 'sub'), join(agents, 'inner', '.claude-config'))
    writeFileSync(join(agents, 'stray-file'), '')
    expect(codexRelaySecretReadRoots()).toEqual([...base,
      join(agents, 'agentlink', '.claude-config'), join(agents, 'deflink', '.claude-config'), join(agents, 'field', 'login')])
    const ws = join(agents, 'deflink')
    const entries = codexRelayFilesystemEntries(ws, RELAY.codexHome)
    for (const target of [outField, outDefault, join(outAgent, '.claude-config')]) expect(entries).toContainEqual([target, 'none'])
    expect(entries).toContainEqual([ws, 'write'])
    expect(entries).toContainEqual([join(ws, '.claude-config'), 'none'])
    // CODEXRELAYOWNWORDS1214: the hidden entry wins over the own-settings read entry for the same path.
    expect(entries).not.toContainEqual([join(ws, '.claude-config'), 'read'])
    expect(entries).toContainEqual([join(ws, 'agent-config.json'), 'read'])
    expect(() => codexRelayFilesystemEntries(join(outDefault, 'ws'), RELAY.codexHome))
      .toThrow(`relay sandbox profile refuses workspace ${join(outDefault, 'ws')}: it is inside ${outDefault}`)
  })

  // CODEXRELAYROOTBOUND1214: an agent's folder is writable from its relay box. A config dir that is or holds the install
  // root, agents/, an agent's folder or HOME would hide every relay workspace, and one that cannot be resolved would make
  // the caller fail closed: neither is listed, each with a warning. A narrow dir is still listed.
  it('T8 does not list an agent config dir that is or holds the install, agents/, an agent folder or HOME, nor an unresolvable one', () => {
    projectRoot = tmp()
    const home = tmp()
    vi.stubEnv('HOME', home)
    const base = codexRelaySecretReadRoots()
    const warn = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never)
    const agents = join(projectRoot, 'agents')
    const agent = (name: string) => { mkdirSync(join(agents, name), { recursive: true }); return join(agents, name) }
    const field = (name: string, dir: string) => writeFileSync(join(agent(name), 'agent-config.json'), JSON.stringify({ claudeConfigDir: dir }))
    const link = (name: string, target: string) => symlinkSync(target, join(agent(name), '.claude-config'))
    const victim = agent('victim')
    link('l-root', projectRoot)
    link('l-slash', '/')
    link('l-home', home)
    link('l-agents', agents)
    field('f-root', projectRoot)
    field('f-slash', '/')
    field('f-tilde', '~')
    field('f-home', home)
    field('f-sibling', victim)
    symlinkSync(join(agent('f-loop'), 'loop'), join(agents, 'f-loop', 'loop'))
    field('f-loop', join(agents, 'f-loop', 'loop'))
    symlinkSync(projectRoot, join(agent('f-nested'), 'sub'))
    field('f-nested', join(agents, 'f-nested', 'sub'))
    // An agent folder that is itself a link: the field names its real target.
    const linkedVictimReal = tmp()
    mkdirSync(agents, { recursive: true })
    symlinkSync(linkedVictimReal, join(agents, 'linked-victim'))
    field('f-linked-real', linkedVictimReal)
    const narrowField = tmp()
    const narrowLink = tmp()
    field('ok-field', narrowField)
    link('ok-link', narrowLink)
    // linked-victim's own .claude-config resolves outside agents/ (inside its real folder, not holding it): hidden (#3522).
    expect(codexRelaySecretReadRoots()).toEqual([...base, join(agents, 'linked-victim', '.claude-config'), narrowField,
      join(agents, 'ok-link', '.claude-config')])
    for (const ws of [victim, join(agents, 'linked-victim'), join(agents, 'l-root'), join(agents, 'f-root')]) {
      const entries = codexRelayFilesystemEntries(ws, RELAY.codexHome)
      expect(entries).toContainEqual([ws, 'write'])
      expect(entries).toContainEqual([narrowField, 'none'])
      expect(entries).toContainEqual([narrowLink, 'none'])
    }
    expect(new Set(warn.mock.calls.map(c => (c[0] as { agent?: string }).agent))).toEqual(new Set(['l-root', 'l-slash', 'l-home',
      'l-agents', 'f-root', 'f-slash', 'f-tilde', 'f-home', 'f-sibling', 'f-loop', 'f-nested', 'f-linked-real']))
  })

  it('T5 hides MAIN_AGENT_CONFIG_DIR, lexically and physically, and only when it is set to a valid path', () => {
    onMac()
    projectRoot = tmp()
    const base = codexRelaySecretReadRoots()
    expect(base).toHaveLength(29)
    for (const unusable of ['', '   ', 'has space', '~other/cfg', '/x/../etc']) {
      mainAgentConfigDir = unusable
      expect(codexRelaySecretReadRoots()).toEqual(base)
    }
    mainAgentConfigDir = '~/bot-login'
    expect(codexRelaySecretReadRoots()).toEqual([...base, join(USER_HOME, 'bot-login')])
    const physical = tmp()
    const linked = join(tmp(), 'bot-login-link')
    symlinkSync(physical, linked)
    mainAgentConfigDir = ` ${linked} `
    expect(codexRelaySecretReadRoots()).toEqual([...base, linked])
    const entries = codexRelayFilesystemEntries(WS, RELAY.codexHome)
    expect(entries).toContainEqual([linked, 'none'])
    expect(entries).toContainEqual([physical, 'none'])
    expect(() => codexRelayFilesystemEntries(join(physical, 'ws'), RELAY.codexHome))
      .toThrow(`relay sandbox profile refuses workspace ${join(physical, 'ws')}: it is inside ${physical}`)
    const missing = join(tmp(), 'not-yet')
    mainAgentConfigDir = missing
    expect(codexRelayFilesystemEntries(WS, RELAY.codexHome)).toContainEqual([missing, 'none'])
  })

  it('T3 refuses the agents root but keeps a nested agent workspace writable', () => {
    projectRoot = tmp()
    const agents = join(projectRoot, 'agents')
    const ws = join(agents, 'x')
    mkdirSync(ws, { recursive: true })
    expect(() => codexRelayFilesystemEntries(agents, RELAY.codexHome)).toThrow(`relay sandbox profile refuses workspace ${agents}: it is ${agents}, which the relay hides`)
    const nested = codexRelayFilesystemEntries(ws, RELAY.codexHome)
    expect(nested).toContainEqual([ws, 'write'])
    expect(nested).toContainEqual([agents, 'none'])
  })
})

// CODEXRELAYOWNWORDS1214 (Samu 97297): an agent whose .claude-config links out of agents/ renders that path hidden, not
// read. Its earlier seat lacks the settings-file line and the channel-state line (CODEXRELAYCHANNELS1216); the start
// adds both, and the file matches a fresh render.
describe('existing relay seat of an agent whose config link points outside agents/', () => {
  it('gets the one line a fresh render adds, keeps the link hidden, and starts', () => {
    projectRoot = tmp()
    const ws = join(projectRoot, 'agents', 'deflink')
    mkdirSync(ws, { recursive: true })
    symlinkSync(tmp(), join(ws, '.claude-config'))
    const home = join(tmp(), 'home')
    mkdirSync(home, { recursive: true })
    const opts = { ...RELAY, codexHome: home }
    const fresh = renderCodexConfig(ws, {}, opts)
    const settingsLine = `${JSON.stringify(join(ws, 'agent-config.json'))} = "read"\n`
    expect(fresh).toContain(`${JSON.stringify(join(ws, '.claude-config'))} = "none"\n`)
    expect(fresh).not.toContain(`${JSON.stringify(join(ws, '.claude-config'))} = "read"`)
    expect(fresh.split(settingsLine)).toHaveLength(2)
    const channelsLine = `${JSON.stringify(join(ws, '.claude'))} = "none"\n`
    expect(fresh.split(channelsLine)).toHaveLength(2)
    writeFileSync(join(home, 'config.toml'), fresh.replace(settingsLine, '').replace(channelsLine, ''))
    expect(() => scaffoldCodexHome(home, ws, {}, 'seat', opts)).not.toThrow()
    expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(fresh)
  })
})

describe('scaffold logging', () => {
  it('warns with names only', () => {
    const spy = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never)
    const home = join(tmp(), 'home')
    const ws = tmp()
    mkdirSync(ws, { recursive: true })
    scaffoldCodexHome(home, ws, {
      'marveen-dashboard': { command: 'node', env: { T: '${T}' } },
      other: { command: 'uvx', env: { K: '${K}' }, args: ['--secret-arg-cxdef'] },
    }, 'seat', RELAY)
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ dropped: ['other'] }), expect.stringContaining('codexSandbox=relay'))
    expect(JSON.stringify(spy.mock.calls)).not.toContain('--secret-arg-cxdef')
  })
})
