// SUBMARKER1217: the dashboard respawn honours the subscription marker. mainRespawnConfigWithAuth hands a stop to its
// caller (before any reap) instead of swallowing it, and a marked respawn command's config branch exports the config
// dir only, so the pane runs on the marker's token. Throwaway dirs only: the credential files come through the
// builder's path seams, never from a checkout's store.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildMainSessionRespawnCmd, mainRespawnConfigWithAuth, PANE_AUTH_PATH, PANE_AUTH_POST_PATH, respawnCustomProviderEnv } from '../web/channel-monitor.js'
import { applyMainAuth, decideMainAuth, mainAuthPaths, MainAuthMarkedStop, type MainAuthDecision } from '../web/main-auth.js'
import { mainConfigDecisionForTest } from '../web/main-config-decision.js'
import { notifySecurityEvent } from '../notify.js'
import { logger } from '../logger.js'

// Guard: a refusal must never reach the real owner notifier from a test.
vi.mock('../notify.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../notify.js')>()), notifySecurityEvent: vi.fn(async () => {}) }))

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  expect(vi.mocked(notifySecurityEvent)).not.toHaveBeenCalled()
  vi.mocked(notifySecurityEvent).mockClear()
})
const tmp = (p = 'mauth-r-') => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d }

// Default deps for calls that may refuse: no real notifier, no real store dir.
const quiet = () => ({ notify: (_t: string) => {}, storeDir: tmp('mauth-r-store-') })

const SELECTED = 'fake-selected-oauth-token'
const decision = (effective: MainAuthDecision['effective']) => ({ configured: 'shared', effective, conflict: null }) as unknown as MainAuthDecision
const answer = (effective: MainAuthDecision['effective']) => () => ({ decision: decision(effective), result: { ok: true, failed: [] as string[] } })

describe('mainRespawnConfigWithAuth with a subscription marker', () => {
  const config = mainConfigDecisionForTest({ isolatedConfigDir: '/cfg', tokenSecretId: 'plan1' })
  const setup = () => { const d = tmp(); return { log: join(d, 'channels-failures.log') } }

  it('marked: the same config, marked, and nothing is logged as a failure', () => {
    const { log } = setup()
    const seen: unknown[] = []
    const r = mainRespawnConfigWithAuth({ ...quiet(),
      resolve: () => config, failuresLog: log, hasMarker: () => true,
      prepare: (kind, dir) => { seen.push([kind, dir]); return answer('marked')() },
    })
    expect(r).toEqual({ ...config, marked: true })
    expect(r.isolatedConfigDir).toBe('/cfg')
    expect(seen).toEqual([['plan-token', '/cfg']])
    expect(existsSync(log)).toBe(false)
  })
  it('a stop is handed to the caller, the same error, with one failures-log line naming the reason', () => {
    const { log } = setup()
    const stop = new MainAuthMarkedStop('marker-token', 'shared', 'main-auth: subscription marker: launch stopped (marker-token)')
    let err: unknown
    try {
      mainRespawnConfigWithAuth({ ...quiet(), resolve: () => config, failuresLog: log, hasMarker: () => true, prepare: () => { throw stop } })
    } catch (e) { err = e }
    expect(err).toBe(stop)
    const lines = readFileSync(log, 'utf-8').trimEnd().split('\n')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d main-auth: subscription marker: respawn refused, the running session is kept \(marker-token\)$/)
  })
  it('a stop with a detail names it in the failures-log line (a settings file kind and key, never a value)', () => {
    const { log } = setup()
    const stop = new MainAuthMarkedStop('marker-settings-credential', 'shared',
      'main-auth: subscription marker: launch stopped (marker-settings-credential: user settings: apiKeyHelper)', 'user settings: apiKeyHelper')
    let err: unknown
    try { mainRespawnConfigWithAuth({ ...quiet(), resolve: () => config, failuresLog: log, hasMarker: () => true, prepare: () => { throw stop } }) } catch (e) { err = e }
    expect(err).toBe(stop)
    expect(readFileSync(log, 'utf-8')).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d main-auth: subscription marker: respawn refused, the running session is kept \(marker-settings-credential: user settings: apiKeyHelper\)\n$/)
  })
  it('the marker exists but the decision threw something else: marker-undecided, not a fallback', () => {
    const { log } = setup()
    expect(() => mainRespawnConfigWithAuth({ ...quiet(),
      resolve: () => config, failuresLog: log, hasMarker: () => true, prepare: () => { throw new Error('dist is older') },
    })).toThrow(expect.objectContaining({ code: 'marked-stop', reason: 'marker-undecided' }))
    expect(readFileSync(log, 'utf-8')).toContain('respawn refused, the running session is kept (marker-undecided)')
  })
  it('the marker exists but the decision is not marked: marker-undecided', () => {
    const { log } = setup()
    expect(() => mainRespawnConfigWithAuth({ ...quiet(), resolve: () => config, failuresLog: log, hasMarker: () => true, prepare: answer('subscription') }))
      .toThrow(expect.objectContaining({ reason: 'marker-undecided' }))
  })
  const undecidedNotice = (name: string, extra: Record<string, unknown>) => it(name, () => {
    const { log } = setup()
    const storeDir = tmp('mauth-r-store-')
    const texts: string[] = []
    expect(() => mainRespawnConfigWithAuth({
      resolve: () => config, failuresLog: log, hasMarker: () => true, ...extra,
      notify: (t: string) => { texts.push(t) }, storeDir,
    } as Parameters<typeof mainRespawnConfigWithAuth>[0])).toThrow(expect.objectContaining({ reason: 'marker-undecided' }))
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain('marker-undecided')
    expect(JSON.parse(readFileSync(join(storeDir, '.main-auth-stop-notice.json'), 'utf-8')).reason).toBe('marker-undecided')
  })
  undecidedNotice('a marker-undecided refusal tells the owner once, into the given store', { prepare: () => { throw new Error('dist is older') } })
  undecidedNotice('a marker-undecided refusal (decision not marked) tells the owner once, into the given store', { prepare: answer('subscription') })
  it('a notifier that throws on a refused respawn is logged with the could-not-be-sent-or-recorded text, and the refusal is unchanged', () => {
    const { log } = setup()
    const storeDir = tmp('mauth-r-store-')
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger)
    try {
      expect(() => mainRespawnConfigWithAuth({
        resolve: () => config, failuresLog: log, hasMarker: () => true, prepare: answer('subscription'),
        notify: () => { throw new Error('send-x') }, storeDir,
      })).toThrow(expect.objectContaining({ reason: 'marker-undecided' }))
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.objectContaining({ message: 'send-x' }) }),
        'main-auth: the owner notice of a refused respawn could not be sent or recorded',
      )
    } finally {
      warn.mockRestore()
    }
  })
  it('no marker: unchanged, the same object back, an error still swallowed, no failures-log line', () => {
    const { log } = setup()
    const r = mainRespawnConfigWithAuth({ ...quiet(), resolve: () => config, failuresLog: log, hasMarker: () => false, prepare: answer('subscription') })
    expect(r).toBe(config)
    expect('marked' in r).toBe(false)
    expect(mainRespawnConfigWithAuth({ ...quiet(), resolve: () => config, failuresLog: log, hasMarker: () => false, prepare: () => { throw new Error('x') } })).toBe(config)
    expect(existsSync(log)).toBe(false)
  })
  it('a refused respawn tells the owner once; a repeat stays quiet; the error and log line are unchanged', () => {
    const { log } = setup()
    const storeDir = tmp('mauth-r-store-')
    const texts: string[] = []
    const stop = new MainAuthMarkedStop('marker-token', 'shared', 'main-auth: subscription marker: launch stopped (marker-token)')
    const run = () => { try { mainRespawnConfigWithAuth({ resolve: () => config, failuresLog: log, hasMarker: () => true, prepare: () => { throw stop }, notify: (t) => { texts.push(t) }, storeDir }) } catch (e) { return e } }
    expect(run()).toBe(stop)
    expect(texts).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(storeDir, '.main-auth-stop-notice.json'), 'utf-8'))).toEqual({ reason: 'marker-token', detail: '' })
    expect(texts[0]).toContain('marker-token')
    expect(texts[0]).toContain('újraindítása elmaradt')
    expect(run()).toBe(stop)
    expect(texts).toHaveLength(1)
    const lines = readFileSync(log, 'utf-8').trimEnd().split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/main-auth: subscription marker: respawn refused, the running session is kept \(marker-token\)$/)
  })
  it('a respawn that is not refused does not notify', () => {
    const { log } = setup()
    const texts: string[] = []
    mainRespawnConfigWithAuth({ resolve: () => config, failuresLog: log, hasMarker: () => true, prepare: answer('marked'), notify: (t) => { texts.push(t) }, storeDir: tmp('mauth-r-store-') })
    expect(texts).toEqual([])
  })
  it('an unwritable failures log does not swallow the stop', () => {
    const stop = new MainAuthMarkedStop('marker-api-mode', 'api', 'stopped')
    expect(() => mainRespawnConfigWithAuth({ ...quiet(),
      resolve: () => config, failuresLog: join(tmp(), 'no-such-dir', 'x.log'), hasMarker: () => true, prepare: () => { throw stop },
    })).toThrow(stop)
  })
})

describe('production wiring (source)', () => {
  it('the marker check reads the install root, all three respawns go through mainRespawnConfigWithAuth, and the fresh respawn names the stop', () => {
    const src = readFileSync(join(process.cwd(), 'src', 'web', 'channel-monitor.ts'), 'utf-8')
    expect(src).toContain('(deps.hasMarker ?? (() => hasSubscriptionMarker(PROJECT_ROOT)))()')
    expect(src.match(/const respawnConfig = mainRespawnConfigWithAuth\(\)/g)?.length).toBe(3)
    // the custom provider of all three goes through respawnCustomProviderEnv (none for a marked launch), never directly
    expect(src.match(/const respawnConfig = mainRespawnConfigWithAuth\(\)\n    const customProviderEnv = respawnCustomProviderEnv\(respawnConfig\)\n/g)?.length).toBe(3)
    expect(src.match(/mainCustomProviderLaunchEnv\(/g)).toBeNull()
    const fresh = src.slice(src.indexOf('async function respawnMarveenSessionFresh'))
    expect(fresh.indexOf('if (err instanceof MainAuthMarkedStop) {')).toBeGreaterThan(-1)
    expect(fresh.indexOf('if (err instanceof MainAuthMarkedStop) {')).toBeLessThan(fresh.indexOf("logger.error({ err }, 'Fresh session respawn failed')"))
    // the API answer names the stop's detail (a settings file kind and key, the failed write steps), never a value
    expect(fresh).toContain("return { ok: false, error: `restart refused, the main agent's running session is kept: ${mainAuthConflictText(err.reason) ?? err.reason}${err.detail ? ` (${err.detail})` : ''}` }")
  })
})

describe('respawnCustomProviderEnv', () => {
  it('marked: no provider lookup at all; unmarked: the provider env for the config dir', () => {
    const calls: Array<string | null> = []
    const env = (dir: string | null) => { calls.push(dir); return 'export ANTHROPIC_MODEL=x && ' }
    const cfg = mainConfigDecisionForTest({ isolatedConfigDir: '/cfg' })
    expect(respawnCustomProviderEnv({ ...cfg, marked: true }, env)).toBe('')
    expect(calls).toEqual([])
    expect(respawnCustomProviderEnv(cfg, env)).toBe('export ANTHROPIC_MODEL=x && ')
    expect(respawnCustomProviderEnv({ ...cfg, marked: false }, env)).toBe('export ANTHROPIC_MODEL=x && ')
    expect(calls).toEqual(['/cfg', '/cfg'])
  })
})

describe('buildMainSessionRespawnCmd for a marked launch', () => {
  const base = { claudePath: '/x/claude', pluginId: 'telegram@claude-plugins-official', model: 'claude-opus-4-8', continueSession: false, channelStateEnv: { name: 'TELEGRAM_STATE_DIR', dir: '/s' } }
  const configs = [
    mainConfigDecisionForTest({ isolatedConfigDir: null, fleetToken: true }),
    mainConfigDecisionForTest({ isolatedConfigDir: '/cfg', fleetToken: true }),
    mainConfigDecisionForTest({ isolatedConfigDir: '/cfg', tokenSecretId: 'plan1' }),
  ]
  it('the config branch exports the dir only: no plan-token lookup, no fleet token (and unmarked, they are there)', () => {
    for (const config of configs) {
      const unmarked = buildMainSessionRespawnCmd({ ...base, config })
      // positive control: the probes below find what an unmarked command carries
      expect(/_plan_token=|export CLAUDE_CODE_OAUTH_TOKEN=/.test(unmarked), JSON.stringify(config)).toBe(true)
      const cmd = buildMainSessionRespawnCmd({ ...base, config: { ...config, marked: true } })
      expect(cmd, JSON.stringify(config)).not.toMatch(/_plan_token=|resolve-plan-token-env|\.claude-oauth-token|export CLAUDE_CODE_OAUTH_TOKEN=/)
      if (config.isolatedConfigDir) expect(cmd).toContain(`&& export CLAUDE_CONFIG_DIR='/cfg' &&`)
      else expect(cmd).not.toContain('CLAUDE_CONFIG_DIR=')
      // the credential files still frame the config branch
      expect(cmd.indexOf(`. '${PANE_AUTH_POST_PATH}'`)).toBeGreaterThan(cmd.indexOf(`. '${PANE_AUTH_PATH}'`))
    }
  })
  it('the path seams replace both credential files', () => {
    const cmd = buildMainSessionRespawnCmd({ ...base, config: configs[0], paneAuthPath: '/t/pa', paneAuthPostPath: '/t/pp' })
    expect(cmd).toContain(`. '/t/pa'`)
    expect(cmd).toContain(`. '/t/pp'`)
    expect(cmd).not.toContain(PANE_AUTH_PATH)
  })
  it('EXECUTED: a marked respawn starts claude on the marker token, with no key, auth token or base URL', () => {
    const store = tmp('mauth-r-store-')
    const cfg = join(tmp('mauth-r-cfg-'), 'cfg')
    mkdirSync(cfg)
    const p = mainAuthPaths(store)
    applyMainAuth(decideMainAuth({
      authMode: 'shared', installMode: 'subscription', vaultKey: '', envKey: 'fake-key', oauthToken: 'fake-fleet-token',
      cfgKind: 'plan-token', cfgDir: cfg, customProvider: false, home: '/home/test', marker: { ok: true, token: SELECTED },
    }), p)
    const probe = `sh -c 'printf "[%s|%s|%s|%s|%s]" "\${CLAUDE_CODE_OAUTH_TOKEN-unset}" "\${ANTHROPIC_API_KEY-unset}" "\${ANTHROPIC_AUTH_TOKEN-unset}" "\${ANTHROPIC_BASE_URL-unset}" "\${CLAUDE_CONFIG_DIR-unset}"; exit 0' probe`
    const env = {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', CLAUDE_CODE_OAUTH_TOKEN: 'fake-fleet-token',
      ANTHROPIC_API_KEY: 'fake-key', ANTHROPIC_AUTH_TOKEN: 'fake-auth', ANTHROPIC_BASE_URL: 'https://proxy.invalid',
    }
    const marked = { ...mainConfigDecisionForTest({ isolatedConfigDir: cfg, tokenSecretId: 'plan1' }), marked: true }
    const run = (paneAuthPostPath: string) => execFileSync('sh', ['-c', buildMainSessionRespawnCmd({
      ...base, claudePath: probe, config: marked, paneAuthPath: p.paneAuth, paneAuthPostPath,
    })], { encoding: 'utf-8', env })
    expect(run(p.paneAuthPost)).toBe(`[${SELECTED}|unset|unset|unset|${cfg}]`)
    // CONTROL: without the post-file the same env reaches claude, so the post-file is what removed it
    expect(run(join(store, 'no-post-file'))).toBe(`[${SELECTED}|fake-key|fake-auth|https://proxy.invalid|${cfg}]`)
  })
})
