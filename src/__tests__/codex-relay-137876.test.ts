import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { MXD_AGENT_SOCK_DEFAULT } from '../web/agent-extra-channels.js'
import { logger } from '../logger.js'
import {
  codexLaunchFilePath,
  codexPhysicalPath,
  codexRelayDeniedReadRoots,
  codexRelayFilesystemEntries,
  codexRelayMxdRunDir,
  preflightCodexHome,
  renderCodexConfig,
  RELAY_DAEMON_FOLDER_NOTICE,
  renderCodexOverrides,
  scaffoldCodexHome,
} from '../web/agent-engine.js'

let projectRoot: string | undefined
vi.mock('../config.js', async original => {
  const config = await original<typeof import('../config.js')>()
  return { ...config, get PROJECT_ROOT() { return projectRoot ?? config.PROJECT_ROOT } }
})

let root: string
let ws: string
let home: string
const opts = { profile: 'relay', agentName: 'relay-137876' } as const
const servers = { 'marveen-dashboard': { command: 'node' } }
const USER_HOME = '/marveen-137876-fixed/user-home'
const noneLine = (path: string) => `${JSON.stringify(path)} = "none"\n`

beforeEach(() => {
  vi.stubEnv('HOME', USER_HOME)
  root = mkdtempSync(join(tmpdir(), 'codex-137876-'))
  mkdirSync(join(root, '.git')) // Keep the project-config walk independent of host /tmp state.
  projectRoot = join(root, 'project')
  ws = join(projectRoot, 'ws')
  home = join(root, 'home')
  mkdirSync(ws, { recursive: true })
})

// RELAYBACKUPS0102: off Linux a linked place has a line by both paths; on Linux by the real one alone.
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const systemIs = (value: string) => Object.defineProperty(process, 'platform', { ...realPlatform, value })
afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform)
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  projectRoot = undefined
  rmSync(root, { recursive: true, force: true })
})

function validSeat(): string {
  scaffoldCodexHome(home, ws, servers, 'seat', opts)
  return readFileSync(join(home, 'config.toml'), 'utf8')
}

function checkSeat(content: string): void {
  writeFileSync(join(home, 'config.toml'), content)
  preflightCodexHome(home, ws, servers, 'seat', opts)
}

describe('relay Codex home, mxd and web/apps containment (#137876)', () => {
  it('T1 denies the home and mxd run dir after store roots, including a physical home', () => {
    systemIs('darwin')
    expect(codexRelayMxdRunDir()).toBe(dirname(MXD_AGENT_SOCK_DEFAULT))
    const parent = join(root, 'physical')
    mkdirSync(parent)
    symlinkSync(parent, join(root, 'link'))
    projectRoot = join(root, 'link', 'project')
    ws = join(projectRoot, 'ws')
    mkdirSync(ws, { recursive: true })
    home = join(root, 'link', 'home', '..', 'home')
    const runDir = codexRelayMxdRunDir()
    const seen = new Set<string>()
    const expected = [
      ['/', 'read'], [ws, 'write'],
      ...codexRelayDeniedReadRoots().map(path => [path, 'none']),
      [resolve(home), 'none'], [codexPhysicalPath(home), 'none'],
      [runDir, 'none'], [codexPhysicalPath(runDir), 'none'],
      ...[join(projectRoot, '.env'), join(projectRoot, 'agents'),
        join(projectRoot, '.channels-config'), join(projectRoot, '.claude', 'channels'),
        join(USER_HOME, '.claude'), join(USER_HOME, '.claude.json'), join(USER_HOME, '.codex'),
        join(USER_HOME, '.config', 'gh'), join(USER_HOME, '.ssh'), join(USER_HOME, '.gmail-mcp'),
        ...['.git-credentials', '.docker/config.json', '.supabase', '.config/rclone', '.config/stripe',
          '.marveen-bridge-signing', 'Library/Keychains', '.marveen', '.local/share/marveen-voice'].map(p => join(USER_HOME, p)),
        join(projectRoot, 'backups'), join(projectRoot, '.mcp.json'),
        ...['.marveen-repair', '.claude.json.backup', '.config/google-calendar-mcp', '.config/marveen/google-service-account.json',
          '.config/google-drive-mcp', '.config/gcloud', '.aws', '.gnupg'].map(p => join(USER_HOME, p))]
        .flatMap(p => [[resolve(p), 'none'], [codexPhysicalPath(p), 'none']]),
    ].filter(([path]) => {
      if (seen.has(path)) return false
      seen.add(path)
      return true
    })
    expect(codexRelayFilesystemEntries(ws, home).slice(0, expected.length)).toEqual(expected)
  })

  it('T1 keeps the first entry when hidden roots overlap', () => {
    const store = codexRelayDeniedReadRoots()[0]
    const entries = codexRelayFilesystemEntries(ws, store)
    expect(entries.filter(([path]) => path === store)).toEqual([[store, 'none']])
    expect(() => codexRelayFilesystemEntries(ws, ws)).toThrow(/relay sandbox profile refuses workspace/)
    expect(codexRelayFilesystemEntries(ws, codexRelayMxdRunDir()).filter(([path]) => path === codexRelayMxdRunDir()))
      .toEqual([[codexRelayMxdRunDir(), 'none']])
  })

  const accessOf = (entries: Array<[string, string]>, p: string): string | undefined => {
    let best: [string, string] | undefined
    for (const e of entries) {
      if (e[0] !== p && !p.startsWith(e[0] === '/' ? '/' : e[0] + '/')) continue
      if (e[0] === '/' && p === '/') { best = e; continue }
      if (best === undefined || e[0].length >= best[0].length) best = e
    }
    return best?.[1]
  }

  it('CODEXRELAYCHANNELS1216: an agent folder under agents/ renders its whole .claude folder none; its own settings stay read', () => {
    const agentWs = join(projectRoot!, 'agents', 'tg-agent')
    const tg = join(agentWs, '.claude', 'channels', 'telegram')
    mkdirSync(tg, { recursive: true })
    writeFileSync(join(tg, '.env'), 'X=1\n')
    writeFileSync(join(tg, 'access.json'), '{}')
    writeFileSync(join(agentWs, '.claude', 'settings.json'), '{}')
    writeFileSync(join(agentWs, 'agent-config.json'), '{}')
    const entries = codexRelayFilesystemEntries(agentWs, home)
    const dotClaude = join(agentWs, '.claude')
    expect(entries).toContainEqual([dotClaude, 'none'])
    expect(entries.some(([p]) => p === join(dotClaude, 'channels'))).toBe(false)
    expect(accessOf(entries, dotClaude)).toBe('none')
    expect(accessOf(entries, join(tg, '.env'))).toBe('none')
    expect(accessOf(entries, join(tg, 'access.json'))).toBe('none')
    expect(accessOf(entries, join(dotClaude, 'settings.json'))).toBe('none')
    expect(accessOf(entries, join(agentWs, 'agent-config.json'))).toBe('read')
    // A different name: a prefix match on .claude must not hide it.
    expect(accessOf(entries, join(agentWs, '.claude-config'))).toBe('read')
    expect(accessOf(entries, join(agentWs, 'notes.md'))).toBe('write')
    const idx = entries.findIndex(([p]) => p === dotClaude)
    expect(idx).toBeGreaterThan(entries.findIndex(([p]) => p === agentWs))
    for (const n of ['agent-config.json', '.claude-config']) {
      expect(idx).toBeGreaterThan(entries.findIndex(([p]) => p === join(agentWs, n)))
    }
    expect(renderCodexConfig(agentWs, servers, { ...opts, codexHome: home })).toContain(noneLine(dotClaude))
  })

  it('CODEXRELAYCHANNELS1216: a .claude that links out of the agent folder: the lexical and the physical .claude path are none', () => {
    const agentWs = join(projectRoot!, 'agents', 'tg-agent')
    mkdirSync(agentWs, { recursive: true })
    const elsewhere = join(root, 'claude-elsewhere')
    mkdirSync(join(elsewhere, 'channels', 'telegram'), { recursive: true })
    writeFileSync(join(elsewhere, 'channels', 'telegram', '.env'), 'X=1\n')
    symlinkSync(elsewhere, join(agentWs, '.claude'))
    const entries = codexRelayFilesystemEntries(agentWs, home)
    const physical = realpathSync(elsewhere)
    expect(entries).toContainEqual([join(agentWs, '.claude'), 'none'])
    expect(entries).toContainEqual([physical, 'none'])
    expect(accessOf(entries, join(physical, 'channels', 'telegram', '.env'))).toBe('none')
  })

  it('T2 keeps entries stable when a missing home below a symlinked parent is created', () => {
    mkdirSync(join(root, 'physical'))
    symlinkSync(join(root, 'physical'), join(root, 'link'))
    home = join(root, 'link', 'nested', 'home')
    const before = codexRelayFilesystemEntries(ws, home)
    mkdirSync(home, { recursive: true })
    expect(codexRelayFilesystemEntries(ws, home)).toEqual(before)
  })

  it('T2 seat round trip on Linux: a home below a symlinked parent renders its real path alone and passes its own check', () => {
    systemIs('linux')
    mkdirSync(join(root, 'physical'))
    symlinkSync(join(root, 'physical'), join(root, 'link'))
    home = join(root, 'link', 'home')
    const content = validSeat()
    const physicalHome = join(realpathSync(join(root, 'physical')), 'home')
    expect(content).toContain(noneLine(physicalHome))
    expect(content).not.toContain(noneLine(resolve(home)))
    expect(() => checkSeat(content)).not.toThrow()
    expect(() => checkSeat(content.replace(noneLine(physicalHome), ''))).not.toThrow()
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(content)
  })

  it('T2 seat round trip: a home below a symlinked parent renders both paths and passes its own check', () => {
    systemIs('darwin')
    mkdirSync(join(root, 'physical'))
    symlinkSync(join(root, 'physical'), join(root, 'link'))
    home = join(root, 'link', 'home')
    const content = validSeat()
    const physicalHome = join(realpathSync(join(root, 'physical')), 'home')
    expect(physicalHome).not.toBe(resolve(home))
    expect(content).toContain(noneLine(resolve(home)))
    expect(content).toContain(noneLine(physicalHome))
    expect(() => checkSeat(content)).not.toThrow()
    // RELAYBACKUPS0102: a missing 'none' line is put back before the check, so the agent never starts without it.
    for (const path of [physicalHome, resolve(home)]) {
      expect(() => checkSeat(content.replace(noneLine(path), ''))).not.toThrow()
      expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(content)
    }
  })

  it.each([undefined, '', 'relative/home'])('T3 requires an absolute home in both relay renderers (%j)', codexHome => {
    const renderOpts = { ...opts, codexHome }
    const message = 'relay sandbox profile needs the absolute Codex home (codexConfigDir) to hide it from the sandbox'
    expect(() => renderCodexConfig(ws, {}, renderOpts)).toThrow(message)
    expect(() => renderCodexOverrides(ws, {}, renderOpts)).toThrow(message)
  })

  it('T3 preserves the full-access output without a home', () => {
    const config = [
      'sandbox_mode = "danger-full-access"', 'approval_policy = "never"',
      'project_doc_max_bytes = 262144', 'project_doc_fallback_filenames = ["CLAUDE.md"]',
      'check_for_update_on_startup = false',
      '', '[notice]', 'hide_full_access_warning = true', '',
      `[projects.${JSON.stringify(ws)}]`, 'trust_level = "trusted"', '', '[mcp_servers]', '',
    ].join('\n')
    const overrides = [
      'sandbox_mode="danger-full-access"', 'approval_policy="never"',
      'check_for_update_on_startup=false',
      'notice.hide_full_access_warning=true', `projects.${ws}.trust_level="trusted"`,
      'project_doc_max_bytes=262144', 'project_doc_fallback_filenames=["CLAUDE.md"]',
    ]
    for (const renderOpts of [undefined, { profile: 'full-access' as const }]) {
      expect(renderCodexConfig(ws, {}, renderOpts)).toBe(config)
      expect(renderCodexOverrides(ws, {}, renderOpts)).toEqual(overrides)
    }
    expect(config).not.toMatch(/web_search|features/)
    expect(overrides.join('\n')).not.toMatch(/web_search|features/)
  })

  it('T4 disables web search once before tables and apps in their own table', () => {
    const lines = renderCodexConfig(ws, servers, { ...opts, codexHome: home }).split('\n')
    expect(lines.filter(line => line === 'web_search = "disabled"')).toHaveLength(1)
    expect(lines.indexOf('web_search = "disabled"')).toBeLessThan(lines.findIndex(line => line.startsWith('[')))
    expect(lines.join('\n')).toContain('[features]\napps = false\ndaemon_auto_start = false\n')
    expect(lines.filter(line => line === 'daemon_auto_start = false')).toHaveLength(1)
  })

  it('T5 disables web search and apps once each in overrides', () => {
    const lines = renderCodexOverrides(ws, servers, { ...opts, codexHome: home })
    expect(lines.filter(line => line === 'web_search="disabled"')).toHaveLength(1)
    expect(lines.filter(line => line === 'features.apps=false')).toHaveLength(1)
    expect(lines.filter(line => line === 'features.daemon_auto_start=false')).toHaveLength(1)
  })

  it('T5 the owner\'s web search switch renders "cached" once in overrides (CODEXWEBSEARCH1224)', () => {
    const lines = renderCodexOverrides(ws, servers, { ...opts, codexHome: home, webSearch: true })
    expect(lines.filter(line => line.startsWith('web_search'))).toEqual(['web_search="cached"'])
  })

  it('T6 scaffolds the hidden paths and accepts subsequent scaffold and preflight', () => {
    const content = validSeat()
    expect(content).toContain(noneLine(resolve(home)))
    expect(content).toContain(noneLine(codexRelayMxdRunDir()))
    expect(() => scaffoldCodexHome(home, ws, servers, 'seat', opts)).not.toThrow()
    expect(() => preflightCodexHome(home, ws, servers, 'seat', opts)).not.toThrow()
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(content)
  })

  it('T6 a seat rendered before #3338 gets daemon_auto_start = false at the next start, and only that line', () => {
    const content = validSeat()
    // The pre-#3338 renderer wrote the same file without this one line.
    const old = content.replace('daemon_auto_start = false\n', '')
    expect(old).not.toBe(content)
    writeFileSync(join(home, 'config.toml'), old, { mode: 0o600 })
    scaffoldCodexHome(home, ws, servers, 'seat', opts)
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(content)
    expect(statSync(join(home, 'config.toml')).mode & 0o777).toBe(0o600)
    scaffoldCodexHome(home, ws, servers, 'seat', opts)
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(content)
    expect(() => preflightCodexHome(home, ws, servers, 'seat', opts)).not.toThrow()
  })

  it('T6 the added line keeps an operator edit and goes under [features], after apps = false', () => {
    const content = validSeat()
    const extra = '\n[projects."/tmp/other"]\napps = false\ntrust_level = "trusted"\n'
    const old = content.replace('apps = false\ndaemon_auto_start = false\n', 'apps = false # kept\n') + extra
    writeFileSync(join(home, 'config.toml'), old)
    scaffoldCodexHome(home, ws, servers, 'seat', opts)
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(
      content.replace('apps = false\ndaemon_auto_start = false\n', 'apps = false # kept\ndaemon_auto_start = false\n') + extra)
  })

  it('T6 preflight (agent create or edit) does not write the seat', () => {
    const content = validSeat()
    const old = content.replace('daemon_auto_start = false\n', '')
    writeFileSync(join(home, 'config.toml'), old)
    preflightCodexHome(home, ws, servers, 'seat', opts)
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(old)
  })

  it('T6 a symlinked seat and a full-access seat are not written', () => {
    const old = validSeat().replace('daemon_auto_start = false\n', '')
    writeFileSync(join(root, 'real.toml'), old)
    unlinkSync(join(home, 'config.toml'))
    symlinkSync(join(root, 'real.toml'), join(home, 'config.toml'))
    scaffoldCodexHome(home, ws, servers, 'seat', opts)
    expect(readFileSync(join(root, 'real.toml'), 'utf8')).toBe(old)
    expect(lstatSync(join(home, 'config.toml')).isSymbolicLink()).toBe(true)

    const fullHome = join(root, 'full-home')
    scaffoldCodexHome(fullHome, ws, servers, 'seat', { profile: 'full-access', agentName: 'relay-137876' })
    const full = readFileSync(join(fullHome, 'config.toml'), 'utf8') + '\n[features]\napps = false\n'
    writeFileSync(join(fullHome, 'config.toml'), full)
    scaffoldCodexHome(fullHome, ws, servers, 'seat', { profile: 'full-access', agentName: 'relay-137876' })
    expect(readFileSync(join(fullHome, 'config.toml'), 'utf8')).toBe(full)
  })

  it('T6 the added line is written by rename, not in place (#3388 N1)', () => {
    const old = validSeat().replace('daemon_auto_start = false\n', '')
    writeFileSync(join(home, 'config.toml'), old)
    // A second hard link sees an in-place write but not a rename over the path.
    linkSync(join(home, 'config.toml'), join(root, 'witness.toml'))
    scaffoldCodexHome(home, ws, servers, 'seat', opts)
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toContain('daemon_auto_start = false')
    expect(readFileSync(join(root, 'witness.toml'), 'utf8')).toBe(old)
  })

  // #3338 follow-up (decision B): an old daemon folder in a relay seat is only reported at start.
  // Every entry with its content, so a rewrite of any seat file is caught, not only a rename or a delete (Dani, #3389 N1).
  const seatState = (): string => JSON.stringify(readdirSync(home, { recursive: true }).map(String).sort()
    .map(p => [p, statSync(join(home, p)).isFile() ? readFileSync(join(home, p), 'utf8') : '<dir>']))
  const daemonWarnings = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter(call => call[1] === RELAY_DAEMON_FOLDER_NOTICE)

  it('T8 a relay seat holding packages/app-server-daemon gets the start notice, and nothing in the seat changes', () => {
    validSeat()
    mkdirSync(join(home, 'packages', 'app-server-daemon', 'current'), { recursive: true })
    writeFileSync(join(home, 'packages', 'app-server-daemon', 'daemon.pid'), '{"pid":1}')
    const before = seatState()
    const spy = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never)
    scaffoldCodexHome(home, ws, servers, 'seat', opts)
    expect(daemonWarnings(spy)).toEqual([[{ home }, RELAY_DAEMON_FOLDER_NOTICE]])
    expect(seatState()).toBe(before)
    // The notice names the folder, never a file below it.
    expect(JSON.stringify(spy.mock.calls)).not.toContain('app-server-daemon/')
  })

  it('T8 no notice without the folder, for a full-access seat or for an overrides seat', () => {
    validSeat()
    const spy = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never)
    scaffoldCodexHome(home, ws, servers, 'seat', opts)
    const fullHome = join(root, 'full-home')
    mkdirSync(join(fullHome, 'packages', 'app-server-daemon'), { recursive: true })
    scaffoldCodexHome(fullHome, ws, servers, 'seat', { profile: 'full-access', agentName: 'relay-137876' })
    const sharedHome = join(root, 'shared-home')
    mkdirSync(join(sharedHome, 'packages', 'app-server-daemon'), { recursive: true })
    scaffoldCodexHome(sharedHome, ws, servers, 'overrides', opts)
    expect(daemonWarnings(spy)).toEqual([])
  })

  it('T6 seeds a missing home under a symlink and accepts it after creation', () => {
    systemIs('darwin')
    mkdirSync(join(root, 'physical'))
    symlinkSync(join(root, 'physical'), join(root, 'link'))
    home = join(root, 'link', 'nested', 'home')
    const content = validSeat()
    expect(content).toContain(noneLine(home))
    expect(content).toContain(noneLine(realpathSync(home)))
    expect(() => scaffoldCodexHome(home, ws, servers, 'seat', opts)).not.toThrow()
    expect(() => preflightCodexHome(home, ws, servers, 'seat', opts)).not.toThrow()
  })

  it('T6 uses the entry point home even when opts names another home', () => {
    const renderOpts = { ...opts, codexHome: join(root, 'wrong-home') }
    scaffoldCodexHome(home, ws, servers, 'seat', renderOpts)
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toContain(noneLine(home))
    expect(() => preflightCodexHome(home, ws, servers, 'seat', renderOpts)).not.toThrow()
    const sharedHome = join(root, 'shared')
    scaffoldCodexHome(sharedHome, ws, servers, 'overrides', renderOpts)
    expect(readFileSync(codexLaunchFilePath(opts.agentName), 'utf8')).toContain(`${JSON.stringify(sharedHome)}="none"`)
    expect(() => preflightCodexHome(sharedHome, ws, servers, 'overrides', renderOpts)).not.toThrow()
  })

  it.each([
    ['missing web_search', (s: string) => s.replace('web_search = "disabled"\n', '')],
    ['live web_search', (s: string) => s.replace('web_search = "disabled"', 'web_search = "live"')],
    ['duplicate web_search', (s: string) => 'web_search = "disabled"\n' + s],
    ['web_search after a table', (s: string) => s.replace('web_search = "disabled"\n', '') + '\n[unrelated]\nweb_search = "disabled"\n'],
    ['tools web_search', (s: string) => s + '\n[tools]\nweb_search = true\n'],
    ['top-level features.apps', (s: string) => 'features.apps = true\n' + s],
    ['top-level profile', (s: string) => 'profile = "x"\n' + s],
    ['profiles table', (s: string) => s + '\n[profiles.x]\nweb_search = "live"\n'],
    ['quoted top-level profile', (s: string) => '"profile" = "x"\n' + s],
    ['quoted profiles table', (s: string) => s + '\n["profiles".x]\nmodel = "y"\n'],
    ['literal-quoted tools table', (s: string) => s + "\n['tools']\nx = 1\n"],
    ['quoted features dotted key', (s: string) => '"features".apps = true\n' + s],
    ['enabled apps', (s: string) => s.replace('[features]\napps = false', '[features]\napps = true')],
    ['extra features key', (s: string) => s.replace('[features]\napps = false', '[features]\napps = false\nweb_search_request = true')],
    ['missing features table', (s: string) => s.replace('[features]\napps = false\ndaemon_auto_start = false\n', '')],
    ['opened home', (s: string) => s.replace(noneLine(resolve(home)), noneLine(resolve(home)).replace('"none"', '"read"'))],
    ['opened mxd run dir', (s: string) => s.replace(noneLine(codexRelayMxdRunDir()), noneLine(codexRelayMxdRunDir()).replace('"none"', '"read"'))],
    ['duplicate features table', (s: string) => s + '\n[features]\napps = false\n'],
    ['duplicate apps', (s: string) => s.replace('apps = false', 'apps = false\napps = false')],
    // #3338: daemon_auto_start is accepted only as the rendered line, once, inside [features].
    ['enabled daemon_auto_start', (s: string) => s.replace('daemon_auto_start = false', 'daemon_auto_start = true')],
    ['duplicate daemon_auto_start', (s: string) => s.replace('daemon_auto_start = false', 'daemon_auto_start = false\ndaemon_auto_start = false')],
    ['other features key next to daemon_auto_start', (s: string) => s.replace('daemon_auto_start = false', 'daemon_auto_start = false\nshell_tool = true')],
    ['top-level features.daemon_auto_start', (s: string) => 'features.daemon_auto_start = false\n' + s],
  ] as const)('T7 refuses a seat with %s', (_name, mutate) => {
    const content = validSeat()
    const changed = mutate(content)
    expect(changed).not.toBe(content)
    expect(() => checkSeat(changed)).toThrow(/codexSandbox=relay refuses/)
  })

  it('T7 puts a missing home or mxd denial back before the agent starts', () => {
    const content = validSeat()
    for (const path of [resolve(home), codexRelayMxdRunDir()]) {
      const changed = content.replace(noneLine(path), '')
      expect(changed).not.toBe(content)
      expect(() => checkSeat(changed)).not.toThrow()
      expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(content)
    }
  })

  it('T7 accepts the valid config and ignores web/apps words in quoted project paths and values', () => {
    const content = validSeat()
    expect(content).toContain('[features]\napps = false\ndaemon_auto_start = false\n')
    expect(() => checkSeat(content)).not.toThrow()
    // A seat rendered before #3338 has no daemon_auto_start line and stays accepted (the line is allowed, not required).
    expect(() => checkSeat(content.replace('daemon_auto_start = false\n', ''))).not.toThrow()
    // Existing validation accepts extra trusted project tables.
    expect(() => checkSeat(content + '\n[projects."/tmp/features-tools-profile"]\ntrust_level = "trusted"\n')).not.toThrow()
    expect(() => checkSeat(content + "\n[projects.'/tmp/features.tools.profile']\ntrust_level = \"trusted\"\n")).not.toThrow()
    expect(() => checkSeat(content + '\n[projects."/srv/a.web_search.features/tools"]\ntrust_level = "trusted"\n')).not.toThrow()
    expect(() => checkSeat('model = "web_search features profile profiles tools"\n' + content)).not.toThrow()
  })

  it.each([
    'web_search = "live"\n',
    '[features]\napps = true\n',
    'profile = "x"\n',
    '[tools]\nweb_search = true\n',
    '[profiles.x]\nweb_search = "live"\n',
    'features.apps = false\n',
    '"web_search" = "live"\n',
    '["features"]\napps = true\n',
    '"profile" = "x"\n',
    '"tools" = { web_search = true }\n',
    "'profile' = 'x'\n",
    '["profiles".x]\nmodel = "y"\n',
  ])('T8 refuses shared config web/apps settings: %s', content => {
    mkdirSync(home)
    writeFileSync(join(home, 'config.toml'), content)
    expect(() => preflightCodexHome(home, ws, servers, 'overrides', opts))
      .toThrow(/codexSandbox=relay refuses.*it sets Codex web search, ChatGPT apps, tools or a config profile.*could re-enable them over the relay overrides/)
  })

  it('T8 accepts unrelated settings in a shared home', () => {
    mkdirSync(home)
    writeFileSync(join(home, 'config.toml'), 'model = "x"\n')
    expect(() => preflightCodexHome(home, ws, servers, 'overrides', opts)).not.toThrow()
  })

  it('R1 accepts its own seeded config when the home path holds "=" or checked words', () => {
    for (const leaf of ['seat.features=relay', 'a.profile=x.tools', 'codex-writable_roots', 'mcp_servers.default_permissions']) {
      home = join(root, leaf)
      const content = validSeat()
      expect(content).toContain(noneLine(resolve(home)))
      expect(() => scaffoldCodexHome(home, ws, servers, 'seat', opts)).not.toThrow()
      expect(() => preflightCodexHome(home, ws, servers, 'seat', opts)).not.toThrow()
    }
  })

  it('R1 still refuses non-rendered or duplicate filesystem lines with those words', () => {
    const content = validSeat()
    const header = '[permissions.marveen-relay.filesystem]\n'
    expect(content).toContain(header)
    for (const extra of ['"/x/writable_roots" = "read"\n', '"/x/mcp_servers" = "write"\n', noneLine(resolve(home))]) {
      expect(() => checkSeat(content.replace(header, header + extra))).toThrow(/codexSandbox=relay refuses/)
    }
    // A 'none' line for a place no longer on the list only hides more (RELAYBACKUPS0102).
    expect(() => checkSeat(content.replace(header, header + '"/x/writable_roots" = "none"\n'))).not.toThrow()
    expect(() => checkSeat(content.replace(header, header + '"/x/old" = "none"\n"/x/old" = "none"\n'))).toThrow(/codexSandbox=relay refuses/)
  })

  it.each([
    'profile = "a=b"\n',
    '"profile" = "x=y"\n',
    "'web_search' = 'live=1'\n",
    '"tools" = { web_search = "a=b" }\n',
  ])('R1 still refuses a web/apps key whose value holds "=": %s', content => {
    mkdirSync(home)
    writeFileSync(join(home, 'config.toml'), content)
    expect(() => preflightCodexHome(home, ws, servers, 'overrides', opts))
      .toThrow(/it sets Codex web search, ChatGPT apps, tools or a config profile/)
  })

  it('R1 accepts a quoted path key holding "=" and a checked word in a shared home', () => {
    mkdirSync(home)
    writeFileSync(join(home, 'config.toml'), '[unrelated]\n"/srv/a.features=1" = "y"\n')
    expect(() => preflightCodexHome(home, ws, servers, 'overrides', opts)).not.toThrow()
  })

  it('D0480 refuses a workspace inside store/, lexically and through a symlink', () => {
    const store = codexRelayDeniedReadRoots()[0]
    const workspace = join(store, 'sub')
    mkdirSync(workspace, { recursive: true })
    expect(() => codexRelayFilesystemEntries(workspace, home))
      .toThrow(/relay sandbox profile refuses workspace .*: it is inside /)
    symlinkSync(workspace, join(root, 'ws-into-store'))
    expect(() => codexRelayFilesystemEntries(join(root, 'ws-into-store'), home)).toThrow(/it is inside /)
    expect(() => renderCodexOverrides(join(store, 'sub'), {}, { ...opts, codexHome: home }))
      .toThrow(/relay sandbox profile refuses workspace/)
  })

  it('D0480 refuses a workspace inside the Codex home and the mxd run dir', () => {
    expect(() => codexRelayFilesystemEntries(join(home, 'sub'), home)).toThrow(/it is inside /)
    expect(() => codexRelayFilesystemEntries(join(codexRelayMxdRunDir(), 'sub'), home)).toThrow(/it is inside /)
  })

  it('D0480 keeps prefix siblings and nested agent workspaces allowed', () => {
    const store = codexRelayDeniedReadRoots()[0]
    const workspace = store + '-other'
    mkdirSync(workspace, { recursive: true })
    expect(() => codexRelayFilesystemEntries(workspace, home)).not.toThrow()
    expect(codexRelayFilesystemEntries(workspace, home)).toContainEqual([workspace, 'write'])
    mkdirSync(home + '2', { recursive: true })
    expect(() => codexRelayFilesystemEntries(home + '2', home)).not.toThrow()
    const agentWorkspace = join(projectRoot!, 'agents', 'x')
    mkdirSync(agentWorkspace, { recursive: true })
    expect(() => codexRelayFilesystemEntries(agentWorkspace, home)).not.toThrow()
    expect(codexRelayFilesystemEntries(agentWorkspace, home)).toContainEqual([agentWorkspace, 'write'])
  })

  it('D0480 keeps an agent workspace allowed when agents/ is a symlink', () => {
    const realAgents = join(root, 'real-agents')
    mkdirSync(join(realAgents, 'y'), { recursive: true })
    symlinkSync(realAgents, join(projectRoot!, 'agents'))
    const agentWorkspace = join(projectRoot!, 'agents', 'y')
    expect(() => codexRelayFilesystemEntries(agentWorkspace, home)).not.toThrow()
    expect(codexRelayFilesystemEntries(agentWorkspace, home)).toContainEqual([agentWorkspace, 'write'])
  })

  it('D0480 refuses an agent workspace when agents/ is a symlink to the store root', () => {
    const store = codexRelayDeniedReadRoots()[0]
    mkdirSync(join(store, 'x'), { recursive: true })
    symlinkSync(store, join(projectRoot!, 'agents'))
    expect(() => codexRelayFilesystemEntries(join(projectRoot!, 'agents', 'x'), home))
      .toThrow(/relay sandbox profile refuses workspace .*: it is inside /)
  })

  it('D0480 refuses an agent workspace when agents/ is the Codex home, directly or through a symlink', () => {
    const agents = join(projectRoot!, 'agents')
    mkdirSync(join(agents, 'x'), { recursive: true })
    expect(() => codexRelayFilesystemEntries(join(agents, 'x'), agents)).toThrow(/it is inside /)
    rmSync(agents, { recursive: true })
    mkdirSync(join(home, 'y'), { recursive: true })
    symlinkSync(home, agents)
    expect(() => codexRelayFilesystemEntries(join(agents, 'y'), home)).toThrow(/it is inside /)
  })

  it('D0480 refuses a workspace inside the other secret roots (channels, gmail, dotenv file)', () => {
    expect(() => codexRelayFilesystemEntries(join(USER_HOME, '.claude', 'channels', 'sub'), home))
      .toThrow(/relay sandbox profile refuses workspace .*: it is inside /)
    expect(() => codexRelayFilesystemEntries(join(USER_HOME, '.gmail-mcp', 'sub'), home))
      .toThrow(/relay sandbox profile refuses workspace .*: it is inside /)
    writeFileSync(join(projectRoot!, '.env'), '')
    expect(() => codexRelayFilesystemEntries(join(projectRoot!, '.env', 'sub'), home))
      .toThrow(/relay sandbox profile refuses workspace .*: it is inside /)
  })

  it('D0480 refuses an agent workspace when agents/ is a symlink to another secret root (channels, gmail)', () => {
    const userHome = join(root, 'user-home')
    vi.stubEnv('HOME', userHome)
    const agents = join(projectRoot!, 'agents')
    for (const secret of [join(userHome, '.claude', 'channels'), join(userHome, '.gmail-mcp')]) {
      mkdirSync(join(secret, 'x'), { recursive: true })
      symlinkSync(secret, agents)
      expect(() => codexRelayFilesystemEntries(join(agents, 'x'), home))
        .toThrow(/relay sandbox profile refuses workspace .*: it is inside /)
      unlinkSync(agents)
    }
  })

  it('D0480 names the install dotenv file in the inside-refusal message', () => {
    writeFileSync(join(projectRoot!, '.env'), '')
    expect(() => codexRelayFilesystemEntries(join(projectRoot!, '.env', 'sub'), home))
      .toThrow("(store/, the Codex home, the mxd run dir, the install dotenv file, the main agent's channel state, ~/.claude, ~/.claude.json, ~/.codex, ~/.config/gh, ~/.ssh, ~/.gmail-mcp or another credential home)")
  })

  it('R1 refuses a workspace that is a hidden path, lexically or physically', () => {
    const runDir = codexRelayMxdRunDir()
    const store = codexRelayDeniedReadRoots()[0]
    mkdirSync(store, { recursive: true })
    symlinkSync(store, join(root, 'store-link'))
    for (const workspace of [runDir, store, join(root, 'store-link')]) {
      expect(() => codexRelayFilesystemEntries(workspace, home)).toThrow(/relay sandbox profile refuses workspace/)
      const overridesMessage = /^\/[A-Za-z0-9_\/-]+$/.test(workspace)
        ? /relay sandbox profile refuses workspace/
        : /codexIdentity=overrides needs an absolute workspace path/
      expect(() => renderCodexOverrides(workspace, {}, { ...opts, codexHome: home })).toThrow(overridesMessage)
    }
  })
})
