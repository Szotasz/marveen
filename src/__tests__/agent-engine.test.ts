import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { homedir, tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { CHANNEL_TOKEN_UNSET, CODEX_LAUNCH_VALUE_RE, codexHomeFor, codexHomeLoggedIn, codexLaunchValues, codexRelayChannelStatePaths, codexRelayFilesystemEntries, omitDefaultCodexIdentity, preflightCodexHome, relayShimPath, renderCodexConfig, resolveAgentEngine, resolveCodexLaunchValue, scaffoldCodexHome, validateAgentEngine } from '../web/agent-engine.js'
import { autoRestartSupportsEngine } from '../auto-restart.js'
import { contextGuardSupportsEngine } from '../context-guard.js'
import { detectPaneState, idleConsideringDimGhost } from '../pane-state.js'

const root = resolve('.')
const sandbox = mkdtempSync(join(root, '.engine-test-'))
afterAll(() => rmSync(sandbox, { recursive: true, force: true }))
const home = join(sandbox, 'home')
const workspace = join(sandbox, 'workspace')
mkdirSync(workspace)
const script = join(root, 'scripts/codex-agent.sh')

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, existsSync: vi.fn(fs.existsSync) }
})
// Getters, not values: agent-engine.ts now imports config.js statically, so
// this factory runs before the module body initializes `sandbox` above --
// evaluating it lazily keeps the consumers reading it at call time.
vi.mock('../config.js', async original => ({
  ...await original<typeof import('../config.js')>(),
  get PROJECT_ROOT() { return sandbox }, get STORE_DIR() { return join(sandbox, 'store') },
}))
// agent-engine.ts imports settings-store.ts (MAIN_AGENT_CONFIG_DIR, CODEXRELAYMAINCFG1213), which reads STORE_DIR
// at import time, before `sandbox` above exists: keep the real store out, with the setting unset.
vi.mock('../settings-store.js', () => ({ getEffectiveSettingValue: () => '' }))


function binary(version: string): string {
  const path = join(sandbox, `codex-${version.replaceAll('.', '-')}`)
  writeFileSync(path, `#!/bin/sh\nif [ "$1" = --version ]; then echo 'codex-cli ${version}'; else env; fi\n`, { mode: 0o700 })
  return path
}
function compose(bin: string, extraEnv: NodeJS.ProcessEnv = {}): string {
  return execFileSync('bash', [script, home, workspace], {
    encoding: 'utf-8', env: { ...process.env, MARVEEN_CODEX_SANDBOX: undefined, MARVEEN_CODEX_BIN: bin, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

describe('per-agent engine pilot', () => {
  it('B4-version refuses relay before 0.163.0 with the found version', () => {
    let message = ''
    try { compose(binary('0.162.9'), { MARVEEN_CODEX_SANDBOX: 'relay' }) } catch (err) { message = (err as Error).message }
    expect(message).toContain('Codex launch error: codexSandbox=relay requires codex >= 0.163.0 (found codex-cli 0.162.9)')
  })

  it.each([
    ['relay', '0.163.0'], ['relay', '1.0.0'], ['full-access', '0.150.0'], [undefined, '0.150.0'], ['', '0.150.0'],
  ])('B4-version composes sandbox=%s version=%s', (profile, version) => {
    const bin = binary(version!)
    expect(compose(bin, { MARVEEN_CODEX_SANDBOX: profile })).toContain(bin)
  })

  // CODEXWEBSEARCH1224: the switch was measured on 0.177.4; an older Codex starts only with it off.
  it('refuses web search before 0.177.4, and only then', () => {
    const on = { MARVEEN_CODEX_SANDBOX: 'relay', MARVEEN_CODEX_WEB_SEARCH: '1' }
    for (const old of ['0.176.9', '0.177.3']) {
      expect(() => compose(binary(old), on)).toThrow(`codexWebSearch requires codex >= 0.177.4 (found codex-cli ${old})`)
      expect(compose(binary(old), { ...on, MARVEEN_CODEX_WEB_SEARCH: '' })).toContain('--run-relay')
    }
    for (const ok of ['0.177.4', '0.178.0', '1.0.0']) expect(compose(binary(ok), on)).toContain('--run-relay')
  })

  it('B4-version refuses an unknown sandbox value', () => {
    expect(() => compose(binary('0.163.0'), { MARVEEN_CODEX_SANDBOX: 'bogus' }))
      .toThrow('Codex launch error: unknown MARVEEN_CODEX_SANDBOX value: bogus')
  })

  it('golden Claude default preserves the original composed command and env byte for byte', () => {
    expect(resolveAgentEngine(undefined)).toBe('claude')
    expect(resolveAgentEngine('')).toBe('claude')
    expect(validateAgentEngine({})).toEqual({ engine: 'claude', codexConfigDir: null, codexIdentity: 'seat', codexSandbox: 'full-access' })
    const source = readFileSync(join(root, 'src/web/agent-process.ts'), 'utf-8')
    // Upstream develop adds ${disallowedToolsFlag()} after --model (#2987); it has its own pin (agent-disallowed-tools.test.ts), so the golden compares the line without it. Same for ${connectorsHuEnv} (connectors-hu-token-env.test.ts) and ${excludeDynamicPromptFlag(name)} (exclude-dynamic-prompt-flag.test.ts).
    // ${agentEnv.exports} (the per-agent env field) has its own pin too (agent-env.test.ts).
    const expression = source.split('\n').find(line => line.trim().startsWith('const buildLaunchCmd ='))!.split('=> ')[1].replace('${disallowedToolsFlag()}', '').replace('${connectorsHuEnv}', '').replace('${excludeDynamicPromptFlag(name)}', '').replace('${agentEnv.exports}', '')
    const golden = JSON.parse(readFileSync(join(root, 'src/__tests__/fixtures/agent-engine/claude-command.json'), 'utf-8')).expression
    // The captured pre-change expression includes every env component and flag.
    const names = ['umaskPrefix', 'venvPathPrefix', 'unsetTokens', 'stateFence', 'autoUpdaterEnv', 'byoUnsetEnv', 'promptSuggestionEnv', 'mcpEnv', 'channelSetup', 'apiKeyEnv', 'claudeConfigEnv', 'helperTokenEnvPiece', 'agentEgressEnv', 'oauthTokenEnv', 'providerEnv', 'stateObserverEnv', 'codeModeEnv', 'launchCwd', 'claudeBin', 'continueFlag', 'skipFlag', 'model', 'shSingleQuote', 'channelFlag', 'worksourceFlags', 'bashSandboxFlag']
    const values = names.map(name => name === 'claudeBin' ? () => '/bin/claude' : name === 'shSingleQuote' ? (s: string) => `'${s}'` : `<${name}>`)
    const composeExpression = (expr: string) => new Function(...names, `return ${expr}`)(...values)
    expect(composeExpression(expression)).toBe(composeExpression(golden))
    expect(expression).toBe(golden)
    // The shell entry point is for the channel owner; it must stay untouched.
    expect(source.indexOf("engineConfig.engine === 'codex'")).toBeLessThan(source.indexOf('const ownOauth = decideOwnOauthToken'))
  })

  it('U1 accepts clearing the Codex config directory on a Claude agent', () => {
    expect(() => validateAgentEngine({ engine: 'claude', codexConfigDir: '' })).not.toThrow()
    expect(validateAgentEngine({ engine: 'claude', codexConfigDir: '' }))
      .toEqual({ engine: 'claude', codexConfigDir: null, codexIdentity: 'seat', codexSandbox: 'full-access' })
  })

  it('U2 restricts Codex to the local dashboard user while allowing Claude execution settings', () => {
    const error = new Error('Codex pilot agents must run locally as the dashboard user')
    expect.soft(() => validateAgentEngine({ engine: 'codex', codexConfigDir: home, runAsUser: 'svc-user' })).toThrow(error)
    expect.soft(() => validateAgentEngine({ engine: 'codex', codexConfigDir: home, remoteHost: 'h1' })).toThrow(error)
    expect(() => validateAgentEngine({ engine: 'codex', codexConfigDir: home })).not.toThrow()
    expect(validateAgentEngine({ engine: 'codex', codexConfigDir: home }).engine).toBe('codex')
    expect(() => validateAgentEngine({ engine: 'claude', runAsUser: 'svc-user', remoteHost: 'h1' })).not.toThrow()
  })

  it('accepts Codex with an absolute config directory', () => {
    expect(validateAgentEngine({ engine: 'codex', codexConfigDir: home }).engine).toBe('codex')
    expect(validateAgentEngine({ engine: 'claude' }).engine).toBe('claude')
  })
  it.each([
    { engine: 'gpt' }, { engine: null }, { engine: 'codex' },
    { engine: 'codex', codexConfigDir: 'relative/home' },
    { engine: 'codex', codexConfigDir: '/safe/../other' },
    { engine: 'codex', codexConfigDir: '/unsafe home' },
    ...['channel', 'channelProvider', 'telegram', 'teams', 'slack', 'extraChannels'].map(key => ({ engine: 'codex', codexConfigDir: home, [key]: 'bound' })),
  ])('rejects invalid engine configuration %j', config => {
    expect(() => validateAgentEngine(config)).toThrow()
  })
  it('rejects existing token-file channel ownership when changing engines', () => {
    expect(() => validateAgentEngine({ engine: 'codex', codexConfigDir: home }, true)).toThrow('channel')
  })

  it('composes a Codex command without Claude auth and delegates environment cleanup', () => {
    const bin = binary('0.150.0')
    const command = compose(bin)
    expect(command).toContain(`CODEX_HOME=${home}`)
    expect(command).toContain(bin)
    for (const key of ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']) expect(command).not.toContain(key)
    const wrapper = readFileSync(script, 'utf-8')
    expect(command).toContain('--run')
    expect(wrapper).toContain('CLAUDE*|ANTHROPIC*) unset "$key"')
    expect(wrapper).toContain('codex_bin=${2:?Codex binary is required}')
    expect(wrapper).toContain('exec "$codex_bin"')
    expect(command).not.toContain('--sandbox')
  })
  it.each(['0.149.0', 'invalid'])('refuses old or malformed binary version %s', version => {
    expect(() => compose(binary(version))).toThrow('0.150')
  })
  it('refuses a missing binary before creating a session', () => {
    expect(() => compose(join(sandbox, 'missing-codex'))).toThrow('Codex launch error')
  })
  it('accepts a later major binary version', () => {
    expect(compose(binary('1.0.0'))).toContain('codex-1-0-0')
  })

  it('scaffolds private CODEX_HOME, inherited dashboard MCP and an independent AGENTS.md', () => {
    writeFileSync(join(workspace, 'CLAUDE.md'), '# Pilot instructions\n')
    // config.toml takes env values only by reference (#2652 B3): both entries are forwarded, none is written as a value.
    scaffoldCodexHome(home, workspace, { dashboard: { command: 'node', args: ['dashboard-server.mjs'], env: { DASHBOARD_TOKEN_FILE: '${DASHBOARD_TOKEN_FILE}', DASHBOARD_SESSION: '${DASHBOARD_SESSION}' } } })
    const toml = readFileSync(join(home, 'config.toml'), 'utf-8')
    expect(toml).toContain('sandbox_mode = "danger-full-access"')
    expect(toml).toContain('approval_policy = "never"')
    expect(toml).toContain('[mcp_servers."dashboard"]')
    expect(toml).toContain('command = "node"')
    expect(toml).toContain('env_vars = ["DASHBOARD_TOKEN_FILE","DASHBOARD_SESSION"]')
    expect(toml).not.toContain('.env]')
    expect(statSync(home).mode & 0o077).toBe(0)
    expect(statSync(join(home, 'config.toml')).mode & 0o077).toBe(0)
    expect(existsSync(join(workspace, 'AGENTS.md'))).toBe(true)
    expect(lstatSync(join(workspace, 'AGENTS.md')).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(workspace, 'AGENTS.md'), 'utf-8')).toBe('# Pilot instructions\n')
    writeFileSync(join(home, 'config.toml'), '# operator config\n')
    scaffoldCodexHome(home, workspace, {})
    expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe('# operator config\n')
  })
  it('skips both kinds of Claude supervision for Codex', () => {
    expect(autoRestartSupportsEngine('codex')).toBe(false)
    expect(contextGuardSupportsEngine('codex')).toBe(false)
    expect(autoRestartSupportsEngine('claude')).toBe(true)
    expect(contextGuardSupportsEngine('claude')).toBe(true)
  })
  it('uses shared prompt readiness for terminal chevrons', () => {
    const idle = '› \n\n  default · 100% context left'
    const typing = '› Draft a response\n\n  default · 100% context left'
    expect(detectPaneState(idle)).toBe('idle')
    expect(detectPaneState(typing)).toBe('typing')
    expect(detectPaneState('• Working (esc to interrupt)\n' + idle)).toBe('busy')
    expect(idleConsideringDimGhost(typing, idle)).toBe(true)
    expect(detectPaneState('› quoted text without a live footer')).toBe('unknown')
  })
})

describe('Codex review regressions', () => {
  it('T1 rejects non-stdio MCP before creating a fresh home', () => {
    const fresh = join(sandbox, 'non-stdio-home')
    expect(() => scaffoldCodexHome(fresh, workspace, { dashboard: { url: 'http://127.0.0.1:9/mcp' } }))
      .toThrow('Codex pilot requires inherited stdio MCP servers')
    expect(existsSync(fresh)).toBe(false)
  })

  it('T2 rejects a value that is not a same-name reference before creating a fresh home', () => {
    const fresh = join(sandbox, 'missing-env-home')
    const previous = process.env.SOME_UNSET_VAR_FOR_TEST
    delete process.env.SOME_UNSET_VAR_FOR_TEST
    try {
      // No ${...} expansion any more (#2652 B3): any value other than ${KEY} for the same KEY is refused as a literal.
      expect(() => scaffoldCodexHome(fresh, workspace, { dashboard: { command: 'node', env: { AUTH: '${SOME_UNSET_VAR_FOR_TEST}' } } }))
        .toThrow('MCP environment variable AUTH of server dashboard would be written into config.toml as a literal value')
      expect(existsSync(fresh)).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.SOME_UNSET_VAR_FOR_TEST
      else process.env.SOME_UNSET_VAR_FOR_TEST = previous
    }
  })

  it('T3 preserves a config that appears before the exclusive create', async () => {
    const fresh = join(sandbox, 'racing-home')
    mkdirSync(fresh)
    const configPath = join(fresh, 'config.toml')
    const known = '# operator wins\n'
    writeFileSync(configPath, known)
    const realExists = (await vi.importActual<typeof import('node:fs')>('node:fs')).existsSync
    const spy = vi.spyOn(fs, 'existsSync').mockImplementation(path => path === configPath ? false : realExists(path))
    try {
      expect(() => scaffoldCodexHome(fresh, workspace, {})).not.toThrow()
      expect(readFileSync(configPath, 'utf-8')).toBe(known)
    } finally {
      spy.mockRestore()
    }
  })

  it('T4 preflights without creating or changing anything and skips existing configs', () => {
    const fresh = join(sandbox, 'preflight-home')
    const servers = { dashboard: { url: 'http://127.0.0.1:9/mcp' } }
    expect(() => preflightCodexHome(fresh, workspace, servers)).toThrow('stdio')
    expect(existsSync(fresh)).toBe(false)
    mkdirSync(fresh, { mode: 0o755 })
    const configPath = join(fresh, 'config.toml')
    writeFileSync(configPath, '# existing\n', { mode: 0o644 })
    const before = [statSync(fresh), statSync(configPath)]
    expect(() => preflightCodexHome(fresh, workspace, servers)).not.toThrow()
    expect(fs.readdirSync(fresh)).toEqual(['config.toml'])
    expect(readFileSync(configPath, 'utf-8')).toBe('# existing\n')
    for (const [i, path] of [fresh, configPath].entries()) {
      expect(statSync(path).mode).toBe(before[i].mode)
      expect(statSync(path).mtimeMs).toBe(before[i].mtimeMs)
    }
    const validFresh = join(sandbox, 'valid-preflight-home')
    expect(() => preflightCodexHome(validFresh, workspace, {})).not.toThrow()
    expect(existsSync(validFresh)).toBe(false)
  })

  it('T6 preserves the exact channel scrub command', () => {
    expect(CHANNEL_TOKEN_UNSET).toBe('unset TELEGRAM_BOT_TOKEN SLACK_BOT_TOKEN SLACK_APP_TOKEN DISCORD_BOT_TOKEN TELEGRAM_STATE_DIR SLACK_STATE_DIR DISCORD_STATE_DIR GOOGLECHAT_STATE_DIR TEAMS_STATE_DIR MARVEEN_MAIN_SESSION_ID')
  })

  it('T8 never writes a sensitive value: no expansion, withheld names refused even forwarded, plain forwarding kept', () => {
    const previous = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN }
    process.env.ANTHROPIC_API_KEY = 'dummy-anthropic-value'
    process.env.TELEGRAM_BOT_TOKEN = 'dummy-channel-value'
    try {
      // #2652 B3: a ${...} inside another value is a literal now, refused before anything is read from the environment.
      for (const env of [{ AUTH: 'Bearer ${ANTHROPIC_API_KEY}' }, { X: '${TELEGRAM_BOT_TOKEN}' }]) {
        let message = ''
        try { renderCodexConfig(workspace, { dashboard: { command: 'node', env } }) } catch (err) { message = (err as Error).message }
        expect(message).toContain('would be written into config.toml as a literal value')
        expect(message).not.toContain('dummy-')
      }
      // A withheld name is refused even as a same-name reference, as in the -c form.
      for (const key of ['ANTHROPIC_API_KEY', 'TELEGRAM_BOT_TOKEN']) {
        expect(() => renderCodexConfig(workspace, { dashboard: { command: 'node', env: { [key]: '${' + key + '}' } } }))
          .toThrow(`MCP environment variable ${key} is withheld from Codex agents`)
      }
      const config = renderCodexConfig(workspace, { dashboard: { command: 'node', env: { DASHBOARD_SESSION: '${DASHBOARD_SESSION}' } } })
      expect(config).toContain('env_vars = ["DASHBOARD_SESSION"]')
      expect(config).not.toContain('dummy-')
      expect(config.endsWith('\n')).toBe(true)
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it('T9 defaults malformed and non-object JSON but keeps unknown engines strict and safe reads tolerant', async () => {
    const { agentDir, readAgentEngineConfig, readAgentEngineConfigSafe } = await import('../web/agent-config.js')
    const dir = agentDir('agent-a')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'agent-config.json')
    for (const content of ['{not json', 'null', '[]', '"codex"', '42', 'true']) {
      writeFileSync(path, content)
      expect(readAgentEngineConfig('agent-a')).toEqual({ engine: 'claude', codexConfigDir: null, codexIdentity: 'seat', codexSandbox: 'full-access' })
    }
    // CODEXCONFHATAR1212: an engine only the agent's own file names (no store record) is no owner decision: the agent
    // reads as claude and waits for the owner; the same unknown engine in the owner-written record stays a strict fault.
    writeFileSync(path, '{"engine":"gpt"}')
    expect(readAgentEngineConfig('agent-a')).toEqual({ engine: 'claude', codexConfigDir: null, codexIdentity: 'seat', codexSandbox: 'full-access', pending: ['engine'] })
    const { seedEngineBoundary } = await import('./helpers/engine-boundary-seed.js')
    const { writeEngineBoundaryRecord, engineBoundaryPath } = await import('../web/agent-engine-boundary.js')
    seedEngineBoundary(join(sandbox, 'store'), 'agent-a', { engine: 'gpt' })
    try {
      expect(() => readAgentEngineConfig('agent-a')).toThrow('agent agent-a: engine must be claude or codex')
      expect(readAgentEngineConfigSafe('agent-a')).toEqual({ engine: 'claude', codexConfigDir: null, codexIdentity: 'seat', codexSandbox: 'full-access' })
    } finally {
      writeEngineBoundaryRecord('agent-a', null, engineBoundaryPath(join(sandbox, 'store')))
    }
  })

  it('T11 keeps context guard status available with an invalid agent engine', async () => {
    const { agentDir } = await import('../web/agent-config.js')
    for (const [name, config] of [['agent-a', '{"engine":"gpt"}'], ['agent-b', '{}']]) {
      const dir = agentDir(name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'agent-config.json'), config)
    }
    const { getContextGuardStatus } = await import('../web/context-guard-runner.js')
    expect(() => getContextGuardStatus()).not.toThrow()
    expect(getContextGuardStatus().map(status => status.agent)).toContain('agent-b')
  })
})

// R1 review (card 2436459e): a seat config.toml left over from an agent's
// earlier full-access life must REFUSE a switch to codexSandbox=relay instead
// of silently keeping danger-full-access and the token-carrying dashboard MCP
// entry. The workspace below only ever feeds the PURE renderers, so a literal
// path is fine (overrides mode rejects '.' in it).
describe('relay profile refuses an incompatible existing seat config', () => {
  // Its own project root (a .git entry) so a stray .git/.codex in the host's /tmp cannot reach the relay
  // project-config check; under tmpdir() because the overrides identity refuses a '.' in the path.
  const relayRoot = mkdtempSync(join(tmpdir(), 'relayseat-'))
  mkdirSync(join(relayRoot, '.git'))
  afterAll(() => rmSync(relayRoot, { recursive: true, force: true }))
  const relayWorkspace = join(relayRoot, 'relay-seat-workspace')
  const relayOpts = { profile: 'relay' as const, agentName: 'relay-agent' }

  const seatHomeWith = (name: string, configToml: string, identity: 'seat' | 'overrides' = 'seat'): string => {
    const home = mkdtempSync(join(sandbox, name))
    mkdirSync(home, { recursive: true })
    // Shim-only fixtures need the same valid sandbox/profile prefix as a fresh seat. Under overrides
    // the shared seat's file may carry no permissions table (F4), so the prefix stops before it there.
    const rendered = renderCodexConfig(relayWorkspace, {}, { ...relayOpts, codexHome: home }).split('[mcp_servers]')[0]
    const prefix = identity === 'overrides' ? rendered.split('[permissions.')[0].replace('web_search = "disabled"\n', '') : rendered
    writeFileSync(join(home, 'config.toml'), (configToml.startsWith('[mcp_servers') ? prefix : '') + configToml)
    return home
  }

  it('throws on a danger-full-access config for the seat identity that is not a full-access render, and only for the relay profile', () => {
    // CODEXOPEN1214: a seat whose own sandbox_mode is danger-full-access is a profile switch: it is moved aside and
    // re-rendered (codex-profile-switch.test.ts), so the refusal is pinned on a file that only mentions it.
    const stale = seatHomeWith('relay-stale-home', 'sandbox_mode = "workspace-write"\n# danger-full-access\napproval_policy = "never"\n')
    expect(() => preflightCodexHome(stale, relayWorkspace, {}, 'seat', relayOpts)).toThrow('codexSandbox=relay')
    expect(() => scaffoldCodexHome(stale, relayWorkspace, {}, 'seat', relayOpts)).toThrow('codexSandbox=relay')
    // The same file is none of the default profile's business: omitted or
    // explicit 'full-access' must behave exactly as before.
    expect(() => preflightCodexHome(stale, relayWorkspace, {}, 'seat')).not.toThrow()
    expect(() => preflightCodexHome(stale, relayWorkspace, {}, 'seat', { profile: 'full-access' })).not.toThrow()
    expect(readFileSync(join(stale, 'config.toml'), 'utf-8')).toContain('# danger-full-access')
  })

  it('throws on a non-shim marveen-dashboard entry for BOTH identities, and passes the shim form', () => {
    // A full-access-era dashboard entry: real command, token as an env literal,
    // no mcp-shim.mjs anywhere in the section.
    const nonShim = [
      'sandbox_mode = "workspace-write"',
      '',
      '[mcp_servers."marveen-dashboard"]',
      'command = "node"',
      'args = ["dist/dashboard-mcp.js"]',
      '"MARVEEN_DASHBOARD_TOKEN" = "/store/agent-tokens/relay-agent.token"',
      '',
    ].join('\n')
    for (const identity of ['seat', 'overrides'] as const) {
      expect(() => preflightCodexHome(seatHomeWith(`relay-nonsm-${identity}-`, nonShim, identity), relayWorkspace, {}, identity, relayOpts))
        .toThrow('codexSandbox=relay')
    }
    // The relay shim form the renderer itself seeds: no throw.
    const shim = [
      '[mcp_servers."marveen-dashboard"]',
      'command = "node"',
      `args = ${JSON.stringify([relayShimPath()])}`,
      '[mcp_servers."marveen-dashboard".env]',
      '"MARVEEN_AGENT_NAME" = "relay-agent"',
      '',
    ].join('\n')
    for (const identity of ['seat', 'overrides'] as const) {
      expect(() => preflightCodexHome(seatHomeWith(`relay-shim-home-${identity}-`, shim, identity), relayWorkspace, {}, identity, relayOpts)).not.toThrow()
      const wrongPath = shim.replace(JSON.stringify([relayShimPath()]), JSON.stringify(['/repo/scripts/codex-relay/mcp-shim.mjs']))
      expect(wrongPath).not.toBe(shim)
      expect(() => preflightCodexHome(seatHomeWith(`relay-shim-path-${identity}-`, wrongPath, identity), relayWorkspace, {}, identity, relayOpts)).toThrow('codexSandbox=relay')
    }
  })

  it('lets overrides identity keep a danger-full-access seat config as long as no non-shim dashboard entry rides in it', () => {
    // Under overrides the agent's own sandbox profile travels as -c overrides,
    // so a danger-full-access seat config is the shared seat's business, not a
    // containment break -- until the dashboard MCP entry carries the token in.
    const plain = seatHomeWith('relay-ovr-home-', 'sandbox_mode = "danger-full-access"\napproval_policy = "never"\n')
    expect(() => preflightCodexHome(plain, relayWorkspace, {}, 'overrides', relayOpts)).not.toThrow()
    const withDashboard = seatHomeWith('relay-ovr-dash-home-', [
      'sandbox_mode = "danger-full-access"',
      '',
      '[mcp_servers."marveen-dashboard"]',
      'command = "node"',
      '"MARVEEN_DASHBOARD_TOKEN" = "/store/agent-tokens/relay-agent.token"',
      '',
    ].join('\n'))
    expect(() => preflightCodexHome(withDashboard, relayWorkspace, {}, 'overrides', relayOpts)).toThrow('codexSandbox=relay')
  })

  // R2-1 (fix 7): the refusal must see BOTH header spellings of the dashboard
  // entry -- the renderer's quoted key and a hand-written bare key -- while
  // counting only ASSIGNMENT lines: a shim path mentioned in a comment (full
  // line or trailing) is prose, not configuration.
  it('refuses a bare-key [mcp_servers.marveen-dashboard] section for both identities', () => {
    // Hand-written TOML spells the key without quotes; before R2-1 the scan
    // only looked for the quoted marker and this section slipped through.
    const bareKey = [
      'sandbox_mode = "workspace-write"',
      '',
      '[mcp_servers.marveen-dashboard]',
      'command = "node"',
      'args = ["dist/dashboard-mcp.js"]',
      '"MARVEEN_DASHBOARD_TOKEN" = "/store/agent-tokens/relay-agent.token"',
      '',
    ].join('\n')
    for (const identity of ['seat', 'overrides'] as const) {
      expect(() => preflightCodexHome(seatHomeWith(`relay-bare-${identity}-`, bareKey, identity), relayWorkspace, {}, identity, relayOpts))
        .toThrow('codexSandbox=relay')
    }
  })

  it('refuses the bare-key spelling unless its lines are the exact shim entry', () => {
    const bareShim = [
      '[mcp_servers.marveen-dashboard]',
      'command = "node /repo/scripts/codex-relay/mcp-shim.mjs"',
      '',
    ].join('\n')
    const exactBareShim = [
      '[mcp_servers.marveen-dashboard]',
      'command = "node"',
      `args = ${JSON.stringify([relayShimPath()])}`,
      '',
    ].join('\n')
    for (const identity of ['seat', 'overrides'] as const) {
      expect(() => preflightCodexHome(seatHomeWith(`relay-bareshim-${identity}-`, bareShim, identity), relayWorkspace, {}, identity, relayOpts)).toThrow('codexSandbox=relay')
      expect(() => preflightCodexHome(seatHomeWith(`relay-exactbare-${identity}-`, exactBareShim, identity), relayWorkspace, {}, identity, relayOpts)).not.toThrow()
    }
  })

  it('refuses a section whose only mcp-shim.mjs mention is a comment, full-line or trailing', () => {
    const commentOnly = [
      '[mcp_servers."marveen-dashboard"]',
      'command = "node"',
      '# TODO: migrate to mcp-shim.mjs',
      '',
    ].join('\n')
    const trailingComment = [
      '[mcp_servers."marveen-dashboard"]',
      'command = "node" # uses mcp-shim.mjs later',
      '',
    ].join('\n')
    for (const identity of ['seat', 'overrides'] as const) {
      expect(() => preflightCodexHome(seatHomeWith(`relay-cmt-line-${identity}-`, commentOnly, identity), relayWorkspace, {}, identity, relayOpts))
        .toThrow('codexSandbox=relay')
      expect(() => preflightCodexHome(seatHomeWith(`relay-cmt-trail-${identity}-`, trailingComment, identity), relayWorkspace, {}, identity, relayOpts))
        .toThrow('codexSandbox=relay')
    }
  })

  it('still accepts a quoted-marker section with a real shim assignment alongside an unrelated comment', () => {
    const shimWithComment = [
      '[mcp_servers."marveen-dashboard"]',
      'command = "node"',
      `args = ${JSON.stringify([relayShimPath()])}`,
      '# mirrors the polling of scripts/codex-relay/relay.mjs',
      '',
    ].join('\n')
    for (const identity of ['seat', 'overrides'] as const) {
      expect(() => preflightCodexHome(seatHomeWith(`relay-shimcmt-${identity}-`, shimWithComment, identity), relayWorkspace, {}, identity, relayOpts)).not.toThrow()
    }
  })

  // R2-2 (P1): the header check spans the whole remainder of the header line,
  // not a fixed 8-character window -- a header closing with many spaces before
  // ']' is still this entry's table, not a longer key to skip past.
  it('refuses a non-shim section whose header closes with eight spaces before the bracket', () => {
    // Eight spaces pushed ']' outside the old lookahead window, so the
    // occurrence was skipped as "not an entry header" and this token-carrying
    // entry rode through preflight unrefused.
    const spacedHeader = [
      '[mcp_servers."marveen-dashboard"        ]',
      'command = "node"',
      'args = ["dist/dashboard-mcp.js"]',
      '"MARVEEN_DASHBOARD_TOKEN" = "/store/agent-tokens/relay-agent.token"',
      '',
    ].join('\n')
    for (const identity of ['seat', 'overrides'] as const) {
      expect(() => preflightCodexHome(seatHomeWith(`relay-spaced-${identity}-`, spacedHeader, identity), relayWorkspace, {}, identity, relayOpts))
        .toThrow('codexSandbox=relay')
    }
  })

  // TOML permits quoted assignment keys, but relay accepts only the rendered spelling.
  it('refuses a shim section whose assignment uses a quoted key (only the rendered spelling is accepted)', () => {
    const quotedKeyShim = [
      '[mcp_servers."marveen-dashboard"]',
      'command = "node"',
      `"args" = ${JSON.stringify([relayShimPath()])}`,
      '',
    ].join('\n')
    expect(() => preflightCodexHome(seatHomeWith('relay-qkey-shim-', quotedKeyShim), relayWorkspace, {}, 'seat', relayOpts)).toThrow('codexSandbox=relay')
  })

  // R2-2 (P1, CRLF): a config written with Windows line endings is the same
  // entry -- the header check must accept the carriage return that precedes
  // the closing bracket, not skip the section as "not an entry header".
  it('refuses a non-shim section in a CRLF config with a clean quoted header', () => {
    const crlfNonShim = [
      '[mcp_servers."marveen-dashboard"]',
      'command = "node"',
      'args = ["dist/dashboard-mcp.js"]',
      '"MARVEEN_DASHBOARD_TOKEN" = "/store/agent-tokens/relay-agent.token"',
      '',
    ].join('\r\n')
    for (const identity of ['seat', 'overrides'] as const) {
      expect(() => preflightCodexHome(seatHomeWith(`relay-crlf-${identity}-`, crlfNonShim, identity), relayWorkspace, {}, identity, relayOpts))
        .toThrow('codexSandbox=relay')
    }
  })

  // R2-2 (P1, mixed whitespace): a header whose pre-bracket whitespace mixes
  // spaces and a carriage return and runs past any fixed window is still this
  // entry's table; pinning the \r member of the character class separately
  // from the eight-space case above.
  it('refuses a non-shim section whose header mixes spaces and a carriage return', () => {
    const mixedHeader = [
      '[mcp_servers."marveen-dashboard"   \r     ]',
      'command = "node"',
      'args = ["dist/dashboard-mcp.js"]',
      '"MARVEEN_DASHBOARD_TOKEN" = "/store/agent-tokens/relay-agent.token"',
      '',
    ].join('\n')
    for (const identity of ['seat', 'overrides'] as const) {
      expect(() => preflightCodexHome(seatHomeWith(`relay-mixed-${identity}-`, mixedHeader, identity), relayWorkspace, {}, identity, relayOpts))
        .toThrow('codexSandbox=relay')
    }
  })

  // CODEXRELAYOWNWORDS1214: a seat rendered before the read entries for the agent's own settings is brought up to date
  // in place, only when its filesystem table is exactly the earlier render; anything else stays with the strict check.
  const ownLines = ['agent-config.json', '.claude-config'].map(n => `${JSON.stringify(join(relayWorkspace, n))} = "read"\n`)
  const chanLines = [...new Set(codexRelayChannelStatePaths(relayWorkspace))].map(p => `${JSON.stringify(p)} = "none"\n`)
  const freshFor = (home: string) => renderCodexConfig(relayWorkspace, {}, { ...relayOpts, codexHome: home })
  const without = (home: string, lines: string[]) => {
    const fresh = freshFor(home)
    for (const line of lines) expect(fresh.split(line).length).toBe(2)
    return lines.reduce((text, line) => text.replace(line, ''), fresh)
  }
  const oldFor = (home: string) => without(home, [...ownLines, ...chanLines])
  const homeWith = (name: string, text: (home: string) => string): string => {
    const home = mkdtempSync(join(sandbox, name))
    writeFileSync(join(home, 'config.toml'), text(home))
    return home
  }

  describe('existing seat without the own-settings read entries', () => {
    it('an exact earlier render gets the two lines, logs once, starts, and then matches a fresh render byte for byte', async () => {
      const { logger } = await import('../logger.js')
      for (const run of ['scaffold', 'preflight'] as const) {
        const home = homeWith(`relay-ownw-old-${run}-`, oldFor)
        const info = vi.spyOn(logger, 'info')
        const go = () => run === 'scaffold'
          ? scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)
          : preflightCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)
        expect(go).not.toThrow()
        expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(freshFor(home))
        const own = info.mock.calls.filter(([, msg]) => String(msg).includes('CODEXRELAYOWNWORDS1214'))
        expect(own).toHaveLength(1)
        expect(own[0][0]).toEqual({ agent: 'relay-agent', configPath: join(home, 'config.toml') })
        expect(String(own[0][1])).toContain('CODEXRELAYCHANNELS1216')
        expect(lstatSync(join(home, 'config.toml')).mode & 0o777).toBe(0o600)
        info.mockClear()
        expect(go).not.toThrow()
        expect(info.mock.calls.filter(([, msg]) => String(msg).includes('CODEXRELAYOWNWORDS1214'))).toHaveLength(0)
        info.mockRestore()
      }
    })

    it('an earlier render with one foreign filesystem line is refused and left as it was', () => {
      const home = homeWith('relay-ownw-foreign-', h => oldFor(h).replace('[features]', '').replace(
        '\n\n\napps = false', '\n"/marveen-ownw-extra" = "read"\n\n[features]\napps = false'))
      const before = readFileSync(join(home, 'config.toml'), 'utf-8')
      expect(before).toContain('"/marveen-ownw-extra" = "read"\n\n[features]')
      expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts))
        .toThrow('unexpected or duplicate relay filesystem setting ("/marveen-ownw-extra" = "read")')
      expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(before)
    })

    // Ábel's review 6324102333, pinned for a MISSING line too: only 'none' lines may be missing one by one.
    it('a render missing its root, its workspace or one of the two own-settings lines is refused and left as it was', () => {
      for (const [i, line] of ['"/" = "read"\n', `${JSON.stringify(relayWorkspace)} = "write"\n`, ...ownLines].entries()) {
        for (const render of [freshFor, (h: string) => without(h, chanLines)]) {
          const home = homeWith(`relay-ownw-short-${i}-`, h => render(h).replace(line, ''))
          const before = readFileSync(join(home, 'config.toml'), 'utf-8')
          expect(before).not.toBe(render(home))
          expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)).toThrow('codexSandbox=relay refuses')
          expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(before)
        }
      }
    })

    it('a seat that already has the lines is left byte for byte', () => {
      const home = homeWith('relay-ownw-new-', freshFor)
      const before = readFileSync(join(home, 'config.toml'))
      const ino = lstatSync(join(home, 'config.toml')).ino
      expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)).not.toThrow()
      expect(readFileSync(join(home, 'config.toml')).equals(before)).toBe(true)
      expect(lstatSync(join(home, 'config.toml')).ino).toBe(ino)
    })

    it('a shared seat under the overrides identity is never written, even when it is an earlier render', () => {
      const home = homeWith('relay-ownw-overrides-', oldFor)
      const before = readFileSync(join(home, 'config.toml'))
      for (const go of [
        () => preflightCodexHome(home, relayWorkspace, {}, 'overrides', relayOpts),
        () => scaffoldCodexHome(home, relayWorkspace, {}, 'overrides', relayOpts),
      ]) expect(go).toThrow('codexSandbox=relay')
      expect(readFileSync(join(home, 'config.toml')).equals(before)).toBe(true)
    })

    it('a link in place of an earlier render is refused, not written through', () => {
      const home = mkdtempSync(join(sandbox, 'relay-ownw-link-'))
      const target = join(mkdtempSync(join(sandbox, 'relay-ownw-target-')), 'real.toml')
      writeFileSync(target, oldFor(home))
      fs.symlinkSync(target, join(home, 'config.toml'))
      const before = readFileSync(target, 'utf-8')
      for (const go of [
        () => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts),
        () => preflightCodexHome(home, relayWorkspace, {}, 'seat', relayOpts),
      ]) expect(go).toThrow('it is not a plain file')
      expect(lstatSync(join(home, 'config.toml')).isSymbolicLink()).toBe(true)
      expect(readFileSync(target, 'utf-8')).toBe(before)
    })
  })

  describe('existing seat without the channel-state entry (CODEXRELAYCHANNELS1216)', () => {
    const noChan = (home: string) => without(home, chanLines)

    it('the hidden channel-state path is the agent\'s whole .claude folder, not its channels subfolder', () => {
      expect(chanLines[0]).toBe(`${JSON.stringify(join(relayWorkspace, '.claude'))} = "none"\n`)
      expect(chanLines.some(l => l.includes(join('.claude', 'channels')))).toBe(false)
    })

    it('a seat with the own-settings lines but without the channel-state line is brought up to date, logs once, and then matches a fresh render byte for byte', async () => {
      const { logger } = await import('../logger.js')
      for (const run of ['scaffold', 'preflight'] as const) {
        const home = homeWith(`relay-chan-old-${run}-`, noChan)
        const info = vi.spyOn(logger, 'info')
        const go = () => run === 'scaffold'
          ? scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)
          : preflightCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)
        expect(go).not.toThrow()
        expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(freshFor(home))
        const chan = info.mock.calls.filter(([, msg]) => String(msg).includes('CODEXRELAYCHANNELS1216'))
        expect(chan).toHaveLength(1)
        expect(String(chan[0][1])).not.toContain('CODEXRELAYOWNWORDS1214')
        expect(chan[0][0]).toEqual({ agent: 'relay-agent', configPath: join(home, 'config.toml') })
        expect(lstatSync(join(home, 'config.toml')).mode & 0o777).toBe(0o600)
        info.mockClear()
        expect(go).not.toThrow()
        expect(info.mock.calls.filter(([, msg]) => String(msg).includes('CODEXRELAYCHANNELS1216'))).toHaveLength(0)
        info.mockRestore()
      }
    })

    it('a seat without the channel-state line and with one foreign filesystem line is refused and left as it was', () => {
      const home = homeWith('relay-chan-foreign-', h => noChan(h).replace('[features]', '').replace(
        '\n\n\napps = false', '\n"/marveen-chan-extra" = "read"\n\n[features]\napps = false'))
      const before = readFileSync(join(home, 'config.toml'), 'utf-8')
      expect(before).toContain('"/marveen-chan-extra" = "read"\n\n[features]')
      expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)).toThrow()
      expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(before)
    })

    it('a config.toml that is a link to such a seat is refused and not written through', () => {
      const home = mkdtempSync(join(sandbox, 'relay-chan-link-'))
      const target = join(mkdtempSync(join(sandbox, 'relay-chan-target-')), 'real.toml')
      writeFileSync(target, noChan(home))
      fs.symlinkSync(target, join(home, 'config.toml'))
      const before = readFileSync(target, 'utf-8')
      expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)).toThrow(/not a plain file/)
      expect(readFileSync(target, 'utf-8')).toBe(before)
    })
  })

  describe('existing seat without none entries a later version added (RELAYBACKUPS0102)', () => {
    const addedRoots = [join(sandbox, 'backups'), join(sandbox, '.mcp.json'),
      ...['.marveen-repair', '.claude.json.backup', '.config/google-calendar-mcp', '.config/marveen/google-service-account.json',
        '.config/google-drive-mcp', '.config/gcloud', '.aws', '.gnupg'].map(p => join(homedir(), p))]
    const addedLines = addedRoots.map(p => `${JSON.stringify(p)} = "none"\n`)

    it('the added places are hidden from a new seat', () => {
      const entries = codexRelayFilesystemEntries(relayWorkspace, mkdtempSync(join(sandbox, 'relay-added-new-')))
      for (const path of addedRoots) expect(entries).toContainEqual([path, 'none'])
    })

    it('every earlier render gets them, logs once, starts, and then matches a fresh render byte for byte', async () => {
      const { logger } = await import('../logger.js')
      for (const run of ['scaffold', 'preflight'] as const) {
        for (const [i, more] of [[], chanLines, [...ownLines, ...chanLines]].entries()) {
          const home = homeWith(`relay-added-${run}-${i}-`, h => without(h, [...addedLines, ...more]))
          const info = vi.spyOn(logger, 'info')
          const go = () => run === 'scaffold'
            ? scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)
            : preflightCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)
          expect(go).not.toThrow()
          expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(freshFor(home))
          const logged = () => info.mock.calls.filter(([, msg]) => String(msg).includes(`${addedRoots.length} none entries for places hidden since (RELAYBACKUPS0102)`))
          expect(logged()).toHaveLength(1)
          expect(lstatSync(join(home, 'config.toml')).mode & 0o777).toBe(0o600)
          info.mockClear()
          expect(go).not.toThrow()
          expect(logged()).toHaveLength(0)
          info.mockRestore()
        }
      }
    })

    it('a Claude login added to the plans later does not stop the agent: its entry is added', () => {
      const plans = join(sandbox, 'store', 'claude-plans.json')
      const login = join(sandbox, 'later-login')
      const home = homeWith('relay-added-plan-', freshFor)
      mkdirSync(join(sandbox, 'store'), { recursive: true })
      try {
        writeFileSync(plans, JSON.stringify([{ id: 'later', configDir: login }]))
        expect(codexRelayFilesystemEntries(relayWorkspace, home)).toContainEqual([login, 'none'])
        expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)).not.toThrow()
        expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(freshFor(home))
      } finally {
        fs.rmSync(plans, { force: true })
      }
    })

    it('a hidden place opened by hand, or a foreign grant, is refused and left as it was', () => {
      for (const [i, line] of [`${JSON.stringify(addedRoots[0])} = "read"\n`, `${JSON.stringify(addedRoots[0])} = "write"\n`,
        `${JSON.stringify(join(addedRoots[0], 'sub'))} = "read"\n`].entries()) {
        const home = homeWith(`relay-added-open-${i}-`, h => freshFor(h).replace(addedLines[0], line))
        const before = readFileSync(join(home, 'config.toml'), 'utf-8')
        expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)).toThrow('codexSandbox=relay refuses')
        expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(before)
      }
    })

    it('the folder behind a linked backups folder stays hidden, and the agent starts, when that folder is gone or the link moves', async () => {
      const { logger } = await import('../logger.js')
      const link = join(sandbox, 'backups')
      const disk = mkdtempSync(join(fs.realpathSync(sandbox), 'relay-disk-'))
      const other = mkdtempSync(join(fs.realpathSync(sandbox), 'relay-other-'))
      const line = (p: string) => `${JSON.stringify(p)} = "none"\n`
      fs.symlinkSync(disk, link)
      try {
        const home = homeWith('relay-leftover-', freshFor)
        const text = () => readFileSync(join(home, 'config.toml'), 'utf-8')
        const first = text()
        expect(first.split(line(disk))).toHaveLength(2)
        fs.rmSync(disk, { recursive: true })
        const warn = vi.spyOn(logger, 'warn')
        for (const go of [scaffoldCodexHome, preflightCodexHome]) {
          expect(() => go(home, relayWorkspace, {}, 'seat', relayOpts)).not.toThrow()
          expect(text()).toBe(first)
        }
        expect(warn.mock.calls.some(([fields, msg]) => JSON.stringify((fields as { kept?: string[] }).kept) === JSON.stringify([disk])
          && String(msg).includes('places no longer on the list stay hidden'))).toBe(true)
        warn.mockRestore()
        fs.unlinkSync(link)
        fs.symlinkSync(other, link)
        expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)).not.toThrow()
        expect(text().split(line(disk))).toHaveLength(2)
        expect(text().split(line(other))).toHaveLength(2)
        expect(text().replace(line(disk), '')).toBe(freshFor(home))
      } finally {
        fs.rmSync(link, { force: true })
      }
    })

    it('a none line no longer on the list goes out below a folder hidden anyway', () => {
      const root = `${JSON.stringify(addedRoots[0])} = "none"\n`
      for (const below of [`${JSON.stringify(join(addedRoots[0], 'old-login'))} = "none"\n`,
        `"/marveen-leftover" = "none"\n"/marveen-leftover/sub" = "none"\n`]) {
        const home = homeWith('relay-leftover-nested-', h => freshFor(h).replace(root, root + below))
        expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)).not.toThrow()
        expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(
          freshFor(home).replace(root, root + (below.startsWith('"/marveen-leftover"') ? '"/marveen-leftover" = "none"\n' : '')))
      }
    })

    it('a listed place below a none line no longer on the list goes out, and the agent starts', () => {
      const link = join(sandbox, 'backups')
      const disk = mkdtempSync(join(fs.realpathSync(sandbox), 'relay-disk-'))
      const below = join(disk, 'backups')
      mkdirSync(below)
      const line = (p: string) => `${JSON.stringify(p)} = "none"\n`
      fs.symlinkSync(disk, link)
      try {
        const home = homeWith('relay-leftover-above-', freshFor)
        fs.unlinkSync(link)
        fs.symlinkSync(below, link)
        expect(freshFor(home)).toContain(line(below))
        for (const go of [scaffoldCodexHome, scaffoldCodexHome, preflightCodexHome]) {
          expect(() => go(home, relayWorkspace, {}, 'seat', relayOpts)).not.toThrow()
          const text = readFileSync(join(home, 'config.toml'), 'utf-8')
          expect(text.split(line(disk))).toHaveLength(2)
          expect(text).not.toContain(line(below))
          expect(text.replace(line(disk), '')).toBe(freshFor(home).replace(line(below), ''))
        }
      } finally {
        fs.rmSync(link, { force: true })
      }
    })

    it('a none line no longer on the list is judged by its real path too, and one that cannot be resolved by its written path', () => {
      const root = `${JSON.stringify(addedRoots[0])} = "none"\n`
      const dir = mkdtempSync(join(fs.realpathSync(sandbox), 'relay-links-'))
      const alias = join(dir, 'alias')
      const loop = join(dir, 'loop')
      const made = !fs.existsSync(relayWorkspace)
      mkdirSync(relayWorkspace, { recursive: true })
      fs.symlinkSync(relayWorkspace, alias)
      fs.symlinkSync(loop, loop)
      try {
        const withLine = (p: string) => homeWith('relay-leftover-real-', h => freshFor(h).replace(root, `${root}${JSON.stringify(p)} = "none"\n`))
        const bad = withLine(alias)
        const before = readFileSync(join(bad, 'config.toml'), 'utf-8')
        expect(() => scaffoldCodexHome(bad, relayWorkspace, {}, 'seat', relayOpts)).toThrow('codexSandbox=relay refuses')
        expect(readFileSync(join(bad, 'config.toml'), 'utf-8')).toBe(before)
        const good = withLine(loop)
        const kept = readFileSync(join(good, 'config.toml'), 'utf-8')
        expect(() => scaffoldCodexHome(good, relayWorkspace, {}, 'seat', relayOpts)).not.toThrow()
        expect(readFileSync(join(good, 'config.toml'), 'utf-8')).toBe(kept)
      } finally {
        if (made) fs.rmdirSync(relayWorkspace)
      }
    })

    it('a none line that would hide the agent itself, an unclear path, a doubled one or one the agent may use is refused and left as it was', () => {
      const root = `${JSON.stringify(addedRoots[0])} = "none"\n`
      const none = (path: string) => `${JSON.stringify(path)} = "none"\n`
      for (const extra of [...['/', relayWorkspace, dirname(relayWorkspace), join(relayWorkspace, 'notes'),
        join(fs.realpathSync(dirname(relayWorkspace)), 'relay-seat-workspace'),
        'relative', '/marveen-x/../y', '/marveen-x/'].map(none),
      none('/marveen-leftover') + none('/marveen-leftover'),
      `${none('/marveen-leftover')}"/marveen-leftover" = "read"\n`,
      '"/marveen-leftover" = "read"\n', '"/marveen-leftover" = "write"\n', '"/marveen\\tx" = "none"\n', '"/marveen-x"="none"\n']) {
        const home = homeWith('relay-leftover-bad-', h => freshFor(h).replace(root, root + extra))
        const before = readFileSync(join(home, 'config.toml'), 'utf-8')
        expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts), extra).toThrow('codexSandbox=relay refuses')
        expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(before)
      }
    })

    it('a comment in the table stays where it is', () => {
      const home = homeWith('relay-added-comment-', h => without(h, addedLines).replace('"/" = "read"\n', '"/" = "read" # owner note\n'))
      expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)).not.toThrow()
      expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(freshFor(home).replace('"/" = "read"\n', '"/" = "read" # owner note\n'))
    })

    // On Linux bubblewrap cannot mount over a link: with the link's own line no command of the agent starts.
    describe('on Linux a place that is a link is hidden at its real place alone', () => {
      const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
      const systemIs = (value: string) => Object.defineProperty(process, 'platform', { ...realPlatform, value })
      const real = fs.realpathSync(sandbox)
      const link = join(sandbox, 'backups')
      const line = (p: string) => `${JSON.stringify(p)} = "none"\n`
      const paths = (home: string, ws = relayWorkspace) => codexRelayFilesystemEntries(ws, home).filter(([, a]) => a === 'none').map(([p]) => p)
      let disk = ''
      beforeEach(() => {
        disk = mkdtempSync(join(real, 'relay-linux-disk-'))
        fs.symlinkSync(disk, link)
        systemIs('linux')
      })
      afterEach(() => {
        Object.defineProperty(process, 'platform', realPlatform)
        fs.rmSync(link, { force: true })
      })

      it('the link has no line, its real place has one; on macOS both have', () => {
        const home = mkdtempSync(join(real, 'relay-linux-'))
        expect(paths(home)).toContain(disk)
        expect(paths(home)).not.toContain(link)
        systemIs('darwin')
        expect(paths(home)).toEqual(expect.arrayContaining([disk, link]))
      })

      it('a place below a linked folder has no line by the written path either', () => {
        const plans = join(sandbox, 'store', 'claude-plans.json')
        mkdirSync(join(sandbox, 'store'), { recursive: true })
        fs.symlinkSync(disk, join(real, 'relay-linux-logins'))
        try {
          writeFileSync(plans, JSON.stringify([{ id: 'later', configDir: join(real, 'relay-linux-logins', 'one') }]))
          const hidden = paths(mkdtempSync(join(real, 'relay-linux-')))
          // the real place is below the linked backups folder's own, which hides it
          expect(hidden).toContain(disk)
          expect(hidden.filter((p) => p.endsWith('/one'))).toEqual([])
        } finally {
          fs.rmSync(plans, { force: true })
          fs.unlinkSync(join(real, 'relay-linux-logins'))
        }
      })

      it('a seat with the line of the link loses it, starts, and keeps the real place hidden while it is away', () => {
        const home = homeWith('relay-linux-seat-', h => { systemIs('darwin'); try { return freshFor(h) } finally { systemIs('linux') } })
        const text = () => readFileSync(join(home, 'config.toml'), 'utf-8')
        expect(text()).toContain(line(link))
        const starts = () => { for (const go of [scaffoldCodexHome, preflightCodexHome]) expect(() => go(home, relayWorkspace, {}, 'seat', relayOpts)).not.toThrow() }
        starts()
        expect(text()).toBe(freshFor(home))
        expect(text()).toContain(line(disk))
        fs.renameSync(disk, `${disk}-away`)
        starts()
        expect(text()).toContain(line(disk))
        expect(text()).not.toContain(line(link))
      })

      it('a link whose real place nothing hides keeps its line: away on a fresh seat, or an old line of a seat', () => {
        fs.rmSync(disk, { recursive: true })
        expect(paths(mkdtempSync(join(real, 'relay-linux-')))).toContain(join(real, 'backups'))
        const old = join(real, 'relay-linux-old-login')
        const elsewhere = mkdtempSync(join(real, 'relay-linux-open-'))
        fs.symlinkSync(elsewhere, old)
        const home = homeWith('relay-linux-kept-', h => freshFor(h).replace('"/" = "read"\n', `"/" = "read"\n${line(old)}`))
        expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)).not.toThrow()
        expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toContain(line(old))
      })

      it('an old line of a link that leads below a hidden folder goes out', () => {
        const old = join(real, 'relay-linux-old-inner')
        mkdirSync(join(disk, 'sub'))
        fs.symlinkSync(join(disk, 'sub'), old)
        const home = homeWith('relay-linux-inner-', h => freshFor(h).replace('"/" = "read"\n', `"/" = "read"\n${line(old)}`))
        expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)).not.toThrow()
        expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(freshFor(home))
      })

      it("a link in the agent's own folder keeps its line", () => {
        const ws = mkdtempSync(join(real, 'relay-linux-ws-'))
        fs.symlinkSync(disk, join(ws, '.claude'))
        const hidden = paths(mkdtempSync(join(real, 'relay-linux-')), ws)
        expect(hidden).toContain(join(ws, '.claude'))
        expect(hidden).toContain(disk)
      })
    })
  })

  // CODEXRELAYNESTED1225: on Linux bubblewrap cannot mount a hidden path inside a folder that is already hidden, so the
  // agent stopped right after its start. The server-given home (store/codex-homes/<name>) is such a path.
  describe('no none entry below an already hidden folder (CODEXRELAYNESTED1225)', () => {
    const store = join(sandbox, 'store')
    const noneLine = (p: string) => `${JSON.stringify(p)} = "none"\n`
    const serverHome = (name: string) => {
      const home = codexHomeFor(name)
      mkdirSync(home, { recursive: true })
      return home
    }
    // What the renderer wrote before: the home's own none line right after the store's.
    const nestedFor = (home: string) => {
      const fresh = freshFor(home)
      expect(fresh.split(noneLine(store)).length).toBe(2)
      return fresh.replace(noneLine(store), noneLine(store) + noneLine(home))
    }

    it('the server-given home gets no line of its own: store/ hides it; a home outside store/ keeps its line', () => {
      const inside = codexRelayFilesystemEntries(relayWorkspace, codexHomeFor('nested'))
      expect(inside).toContainEqual([store, 'none'])
      expect(inside.map(([p]) => p)).not.toContain(codexHomeFor('nested'))
      const outside = join(sandbox, 'homes-outside', 'nested')
      expect(codexRelayFilesystemEntries(relayWorkspace, outside)).toContainEqual([outside, 'none'])
      // A sibling whose name only starts the same is not below store/.
      expect(codexRelayFilesystemEntries(relayWorkspace, store + '-2')).toContainEqual([store + '-2', 'none'])
    })

    it('the closest parent decides: the .claude of an agent under the hidden agents/ stays hidden in its writable folder', () => {
      const ws = join(sandbox, 'agents', 'nested-agent')
      mkdirSync(ws, { recursive: true })
      const entries = codexRelayFilesystemEntries(ws, codexHomeFor('nested-agent'))
      expect(entries).toContainEqual([join(sandbox, 'agents'), 'none'])
      expect(entries).toContainEqual([ws, 'write'])
      expect(entries).toContainEqual([join(ws, '.claude'), 'none'])
      expect(entries).toContainEqual([join(ws, 'agent-config.json'), 'read'])
    })

    it('a home that links out of store/ keeps the line of its real path', () => {
      const real = mkdtempSync(join(sandbox, 'nested-real-'))
      mkdirSync(join(store, 'codex-homes'), { recursive: true })
      fs.symlinkSync(real, codexHomeFor('nested-link'))
      const entries = codexRelayFilesystemEntries(relayWorkspace, codexHomeFor('nested-link'))
      expect(entries).toContainEqual([real, 'none'])
      expect(entries.map(([p]) => p)).not.toContain(codexHomeFor('nested-link'))
    })

    it('a seat rendered with the nested line loses it, logs once, starts, and then matches a fresh render byte for byte', async () => {
      const { logger } = await import('../logger.js')
      for (const run of ['scaffold', 'preflight'] as const) {
        // Today's rows, and the two earlier renders on top of the nested line.
        for (const [i, missing] of [[], chanLines, [...ownLines, ...chanLines]].entries()) {
          const home = serverHome(`nested-${run}-${i}`)
          writeFileSync(join(home, 'config.toml'), missing.reduce((text, l) => text.replace(l, ''), nestedFor(home)))
          const info = vi.spyOn(logger, 'info')
          const go = () => run === 'scaffold'
            ? scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)
            : preflightCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)
          expect(go).not.toThrow()
          expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(freshFor(home))
          const logged = () => info.mock.calls.filter(([, msg]) => String(msg).includes('CODEXRELAYNESTED1225'))
          expect(logged()).toHaveLength(1)
          expect(String(logged()[0][1])).toContain('removed 1 none line(s)')
          expect(String(logged()[0][1]).includes('CODEXRELAYCHANNELS1216')).toBe(i > 0)
          expect(lstatSync(join(home, 'config.toml')).mode & 0o777).toBe(0o600)
          info.mockClear()
          expect(go).not.toThrow()
          expect(logged()).toHaveLength(0)
          info.mockRestore()
        }
      }
    })

    it('a nested seat without the store line gets it back, and then matches a fresh render byte for byte', () => {
      const home = serverHome('nested-nostore')
      writeFileSync(join(home, 'config.toml'), nestedFor(home).replace(noneLine(store), ''))
      expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)).not.toThrow()
      expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(freshFor(home))
    })

    it('a nested seat with one foreign filesystem line is refused and left as it was', () => {
      for (const [name, change] of [
        ['nested-foreign', (t: string) => t.replace(noneLine(store), noneLine(store) + '"/marveen-nested-extra" = "read"\n')],
        ['nested-twice', (t: string) => t.replace(noneLine(store), noneLine(store) + noneLine(store))],
      ] as Array<[string, (t: string) => string]>) {
        const home = serverHome(name)
        const before = change(nestedFor(home))
        expect(before).not.toBe(nestedFor(home))
        writeFileSync(join(home, 'config.toml'), before)
        expect(() => scaffoldCodexHome(home, relayWorkspace, {}, 'seat', relayOpts)).toThrow('codexSandbox=relay refuses')
        expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toBe(before)
      }
    })
  })
})

// CODEXUI1213: the server-given Codex home, the login sign, and the model and effort values.
describe('Codex home, login sign and launch values', () => {
  it('codexHomeFor gives store/codex-homes/<name>, which the relay hides as part of store/', () => {
    expect(codexHomeFor('pilot')).toBe(join(sandbox, 'store', 'codex-homes', 'pilot'))
    for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a\0b']) expect(() => codexHomeFor(bad)).toThrow(/Codex home agent name/)
  })

  it('the server-given home passes the codexConfigDir check and the relay workspace check', () => {
    const cfg = validateAgentEngine({ engine: 'codex', codexConfigDir: codexHomeFor('pilot') })
    expect(cfg.codexConfigDir).toBe(codexHomeFor('pilot'))
    expect(() => preflightCodexHome(cfg.codexConfigDir!, workspace, {}, 'seat', { profile: 'relay', agentName: 'pilot' })).not.toThrow()
  })

  it('codexHomeLoggedIn: only a regular auth.json counts, its content never matters', () => {
    const h = join(sandbox, 'login-home')
    mkdirSync(h, { recursive: true })
    expect(codexHomeLoggedIn(h)).toBe(false)
    expect(codexHomeLoggedIn(join(sandbox, 'no-such-home'))).toBe(false)
    writeFileSync(join(h, 'auth.json'), '')
    expect(codexHomeLoggedIn(h)).toBe(true)
    rmSync(join(h, 'auth.json'))
    fs.symlinkSync(join(sandbox, 'workspace'), join(h, 'auth.json'))
    expect(codexHomeLoggedIn(h)).toBe(false)
    rmSync(join(h, 'auth.json'))
    mkdirSync(join(h, 'auth.json'))
    expect(codexHomeLoggedIn(h)).toBe(false)
  })

  it('a launch value is argv-safe and only valid on codex; null and absent mean not set', () => {
    expect(resolveCodexLaunchValue('codexModel', 'gpt-5.1-codex', 'codex')).toBe('gpt-5.1-codex')
    expect(resolveCodexLaunchValue('codexEffort', 'x_HIGH.2', 'codex')).toBe('x_HIGH.2')
    expect(resolveCodexLaunchValue('codexModel', 'a'.repeat(64), 'codex')).toBe('a'.repeat(64))
    expect(resolveCodexLaunchValue('codexModel', undefined, 'codex')).toBeUndefined()
    expect(resolveCodexLaunchValue('codexModel', null, 'claude')).toBeUndefined()
    for (const bad of ['', ' ', 'a b', 'a"b', "a'b", 'a=b', 'a;b', '$(x)', 'a\nb', 'a'.repeat(65), 5, true, ['x'],
      // CODEXLAUNCHDASH1213: the first character is a letter or digit.
      '-', '-m', '--version', '--dangerously-bypass-approvals-and-sandbox', '.hidden', '_x']) {
      expect(() => resolveCodexLaunchValue('codexModel', bad, 'codex')).toThrow(/codexModel must be 1 to 64/)
    }
    expect(() => resolveCodexLaunchValue('codexEffort', 'high', 'claude')).toThrow(/codexEffort is only valid for engine=codex/)
    expect(CODEX_LAUNCH_VALUE_RE.test('a-b.c_D9')).toBe(true)
    expect(resolveCodexLaunchValue('codexModel', '9-x', 'codex')).toBe('9-x')
    expect(resolveCodexLaunchValue('codexEffort', 'a-', 'codex')).toBe('a-')
  })

  it('validateAgentEngine carries them only when set, so an old config keeps its shape', () => {
    const base = { engine: 'codex', codexConfigDir: '/opt/codex-home' }
    expect(validateAgentEngine(base)).toEqual({ engine: 'codex', codexConfigDir: '/opt/codex-home', codexIdentity: 'seat', codexSandbox: 'relay' })
    expect(validateAgentEngine({ ...base, codexModel: 'm', codexEffort: 'e' })).toEqual({ engine: 'codex', codexConfigDir: '/opt/codex-home', codexIdentity: 'seat', codexSandbox: 'relay', codexModel: 'm', codexEffort: 'e' })
    expect(codexLaunchValues({ codexModel: 'm', codexEffort: null }, 'codex')).toEqual({ codexModel: 'm' })
    expect(() => validateAgentEngine({ engine: 'claude', codexModel: 'm' })).toThrow(/only valid for engine=codex/)
  })

  it('the persisted agent-config.json never carries them: they live in the boundary store only', () => {
    expect(omitDefaultCodexIdentity({ engine: 'codex', codexConfigDir: '/x', codexModel: 'm', codexEffort: 'e', keep: 1 }))
      .toEqual({ engine: 'codex', codexConfigDir: '/x', keep: 1 })
  })
})
