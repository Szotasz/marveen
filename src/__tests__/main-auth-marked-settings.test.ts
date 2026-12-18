// SUBMARKER1217: a marked launch also stops when a Claude settings file would put another credential, provider or
// endpoint in front of the marked token. A settings file's env value overwrites the variable the shell exported, so the
// post-file's unset cannot reach it, and an apiKeyHelper or a cloud-provider switch outranks CLAUDE_CODE_OAUTH_TOKEN.
// Throwaway dirs only: the vault and the agent config are mocked, and no test reads the machine's settings files.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../web/vault.js', () => ({ getSecret: () => null }))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  readAgentAuthMode: () => 'shared',
  readAgentCustomProvider: () => null,
}))

const {
  decideMainAuth, gatherMainAuthInputs, mainAuthPaths, MainAuthMarkedStop, MARKER_SETTINGS_ENV_KEYS, MARKER_SETTINGS_HELPER_KEYS, markerSettingsFiles,
  mainAuthConflictText, prepareMainAuth, settingsCredentialSource, storedLoginPresent,
  announceMarkedStop, clearMarkedStopNotice, markedStopNotice, markedStopNoticePath,
} = await import('../web/main-auth.js')
const { managedSettingsPath } = await import('../web/org-managed-settings.js')
type MainAuthInputs = import('../web/main-auth.js').MainAuthInputs

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const tmp = (p = 'mauth-s-') => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d }

const SELECTED = 'fake-selected-oauth-token'
const SECRET = 'fake-settings-secret-value'
const hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }

/** The five files, in markerSettingsFiles' order, under a throwaway root (the shared root: no config dir). */
const files = (root: string) => markerSettingsFiles(join(root, 'project'), null, join(root, 'home'), join(root, 'managed', 'managed-settings.json'))
const KINDS = ['user settings', 'server-managed settings', 'project settings', 'project local settings', 'managed settings']

const base = (o: Partial<MainAuthInputs> = {}): MainAuthInputs => ({
  authMode: 'shared', installMode: 'subscription', vaultKey: '', envKey: '', oauthToken: 'fake-other-oauth-token',
  cfgKind: 'shared', cfgDir: null, customProvider: false, home: '/home/test', ...o,
})

describe('markerSettingsFiles', () => {
  it('the shared root reads the home .claude, a config dir its own; then the project two and the managed file', () => {
    expect(markerSettingsFiles('/inst', null, '/h', '/m.json')).toEqual([
      { kind: 'user settings', path: '/h/.claude/settings.json' },
      { kind: 'server-managed settings', path: '/h/.claude/remote-settings.json' },
      { kind: 'project settings', path: '/inst/.claude/settings.json' },
      { kind: 'project local settings', path: '/inst/.claude/settings.local.json' },
      { kind: 'managed settings', path: '/m.json' },
      { kind: 'managed settings drop-in', path: '/managed-settings.d', dir: true },
    ])
    expect(markerSettingsFiles('/inst', '/cfg', '/h', '/m.json').slice(0, 2).map((f) => f.path))
      .toEqual(['/cfg/settings.json', '/cfg/remote-settings.json'])
    expect(markerSettingsFiles('/inst', null, '/h').slice(-2)).toEqual([{ kind: 'managed settings', path: managedSettingsPath() },
      { kind: 'managed settings drop-in', path: join(dirname(managedSettingsPath()), 'managed-settings.d'), dir: true }])
  })
})

describe('settingsCredentialSource', () => {
  it('no file, a blank file, an empty object, other keys, a non-object: nothing', () => {
    const root = tmp()
    const f = files(root)
    expect(f.map((x) => x.kind)).toEqual([...KINDS, 'managed settings drop-in'])
    expect(settingsCredentialSource(f)).toBe('')
    for (const text of ['', '  \n', '{}', '[]', 'null', '"x"', '{"env":["ANTHROPIC_API_KEY"]}', '{"env":"ANTHROPIC_API_KEY=x"}',
      '{"env":{"DISABLE_AUTO_COMPACT":"1","CLAUDE_CODE_EFFORT_LEVEL":"high"},"model":"x","permissions":{},"hooks":{}}']) {
      put(f[0].path, text)
      expect(settingsCredentialSource(f), text).toBe('')
    }
  })
  it('each credential key, in each file: the file kind and the key, never the value', () => {
    expect([...MARKER_SETTINGS_ENV_KEYS]).toEqual([
      'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE',
      'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
    ])
    for (let i = 0; i < KINDS.length; i++) {
      for (const k of MARKER_SETTINGS_ENV_KEYS) {
        const f = files(tmp())
        put(f[i].path, JSON.stringify({ env: { DISABLE_AUTO_COMPACT: '1', [k]: SECRET } }))
        const got = settingsCredentialSource(f)
        expect(got, `${KINDS[i]}/${k}`).toBe(`${KINDS[i]}: env ${k}`)
        expect(got).not.toContain(SECRET)
      }
    }
  })
  it('a credential or headers helper, in each file', () => {
    expect([...MARKER_SETTINGS_HELPER_KEYS]).toEqual(['apiKeyHelper', 'customHeadersHelper'])
    for (let i = 0; i < KINDS.length; i++) {
      for (const h of MARKER_SETTINGS_HELPER_KEYS) {
        const f = files(tmp())
        put(f[i].path, JSON.stringify({ [h]: `/bin/echo ${SECRET}` }))
        expect(settingsCredentialSource(f)).toBe(`${KINDS[i]}: ${h}`)
      }
    }
  })
  it('the managed drop-in directory: each key and helper in a *.json there; hidden and other files skipped; managed-settings.json first', () => {
    const drop = (root: string) => join(root, 'managed', 'managed-settings.d')
    for (const k of MARKER_SETTINGS_ENV_KEYS) {
      const root = tmp()
      put(join(drop(root), '10-auth.json'), JSON.stringify({ env: { [k]: SECRET } }))
      expect(settingsCredentialSource(files(root)), k).toBe(`managed settings drop-in: env ${k}`)
    }
    for (const h of MARKER_SETTINGS_HELPER_KEYS) {
      const root = tmp()
      put(join(drop(root), '20-x.json'), JSON.stringify({ [h]: 'x' }))
      expect(settingsCredentialSource(files(root)), h).toBe(`managed settings drop-in: ${h}`)
    }
    const root = tmp()
    put(join(drop(root), '.10-hidden.json'), JSON.stringify({ apiKeyHelper: 'x' }))
    put(join(drop(root), '20-notes.txt'), JSON.stringify({ apiKeyHelper: 'x' }))
    put(join(drop(root), '30-plain.json'), JSON.stringify({ env: { DISABLE_AUTO_COMPACT: '1' } }))
    expect(settingsCredentialSource(files(root))).toBe('')
    put(join(drop(root), '40-z.json'), JSON.stringify({ apiKeyHelper: 'x' }))
    put(join(drop(root), '35-a.json'), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: SECRET } }))
    expect(settingsCredentialSource(files(root))).toBe('managed settings drop-in: env ANTHROPIC_AUTH_TOKEN')
    put(join(root, 'managed', 'managed-settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: SECRET } }))
    expect(settingsCredentialSource(files(root))).toBe('managed settings: env ANTHROPIC_BASE_URL')
  })
  it('several drop-in files with a credential: the alphabetically first is named (the merge order), whatever the directory order', () => {
    const root = tmp()
    // each file with another key: the first in name order is named. (Node's readdirSync already answers in name order on
    // this platform, while the raw directory order on ext4 is not; the reader sorts anyway, the merge order is its own.)
    MARKER_SETTINGS_ENV_KEYS.forEach((k, n) => put(join(root, 'managed', 'managed-settings.d', `${String(n).padStart(2, '0')}-k.json`), JSON.stringify({ env: { [k]: SECRET } })))
    expect(settingsCredentialSource(files(root))).toBe(`managed settings drop-in: env ${MARKER_SETTINGS_ENV_KEYS[0]}`)
  })
  it('a drop-in directory or file that is there but cannot be read counts', () => {
    const a = tmp()
    put(join(a, 'managed', 'managed-settings.d'), 'a file where the directory should be')
    expect(settingsCredentialSource(files(a))).toBe('managed settings drop-in: unreadable')
    const b = tmp()
    mkdirSync(join(b, 'managed', 'managed-settings.d', '10-dir.json'), { recursive: true })
    expect(settingsCredentialSource(files(b))).toBe('managed settings drop-in: unreadable')
    const c = tmp()
    put(join(c, 'managed', 'managed-settings.d', '10-bad.json'), '{"env": ')
    expect(settingsCredentialSource(files(c))).toBe('managed settings drop-in: not valid JSON')
  })
  it('an empty or null value is nothing; any other value counts, whatever its type', () => {
    const f = files(tmp())
    for (const v of ['', null]) {
      put(f[0].path, JSON.stringify({ apiKeyHelper: v, customHeadersHelper: v, env: { ANTHROPIC_API_KEY: v, CLAUDE_CODE_USE_BEDROCK: v } }))
      expect(settingsCredentialSource(f), String(v)).toBe('')
    }
    for (const v of [0, false, '0', ' ', true]) {
      put(f[0].path, JSON.stringify({ env: { CLAUDE_CODE_USE_VERTEX: v } }))
      expect(settingsCredentialSource(f), String(v)).toBe('user settings: env CLAUDE_CODE_USE_VERTEX')
      put(f[0].path, JSON.stringify({ apiKeyHelper: v }))
      expect(settingsCredentialSource(f), String(v)).toBe('user settings: apiKeyHelper')
    }
  })
  it('a file that is there but cannot be read or parsed counts: nothing in it can be ruled out', () => {
    const a = files(tmp())
    mkdirSync(a[0].path, { recursive: true })
    expect(settingsCredentialSource(a)).toBe('user settings: unreadable')
    const b = files(tmp())
    put(dirname(b[0].path), 'a file where the .claude dir should be')
    expect(settingsCredentialSource(b)).toBe('user settings: unreadable')
    const c = files(tmp())
    put(c[3].path, '{"env": {"ANTHROPIC_API_KEY": ')
    expect(settingsCredentialSource(c)).toBe('project local settings: not valid JSON')
  })
  it('the first file that has one is named', () => {
    const f = files(tmp())
    put(f[4].path, JSON.stringify({ env: { ANTHROPIC_BASE_URL: SECRET } }))
    put(f[2].path, JSON.stringify({ apiKeyHelper: 'x' }))
    expect(settingsCredentialSource(f)).toBe('project settings: apiKeyHelper')
    put(f[0].path, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: SECRET } }))
    expect(settingsCredentialSource(f)).toBe('user settings: env ANTHROPIC_AUTH_TOKEN')
  })
})

describe('decideMainAuth with a settings credential', () => {
  const ok = { ok: true as const, token: SELECTED }
  const STOPPED = {
    configured: 'shared', effective: 'stopped', keySource: null, key: '', token: '', postUnset: [], postExportToken: false,
    stampTarget: null, ledgered: false, conflict: 'marker-settings-credential',
  }
  it('marked: stopped, with the reason', () => {
    expect(decideMainAuth(base({ marker: ok, settingsCredential: 'user settings: apiKeyHelper' }))).toEqual(STOPPED)
  })
  it('the order: the env-file endpoint and every earlier stop come first', () => {
    expect(decideMainAuth(base({ marker: ok, settingsCredential: 'x', envBaseUrl: 'https://proxy.invalid' })).conflict).toBe('marker-base-url')
    expect(decideMainAuth(base({ marker: ok, settingsCredential: 'x', cfgKind: 'own-login', cfgDir: '/own' })).conflict).toBe('marker-own-login')
    expect(decideMainAuth(base({ marker: ok, settingsCredential: 'x', authMode: 'api' })).conflict).toBe('marker-api-mode')
  })
  it('none: marked, and the post-file unsets the cloud-provider switches too', () => {
    const d = decideMainAuth(base({ marker: ok, settingsCredential: '' }))
    expect(d.effective).toBe('marked')
    expect(d.postUnset).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS',
      'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE',
      'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CONFIG_DIR'])
  })
  it('without a marker the field changes nothing', () => {
    for (const authMode of ['shared', 'api'] as const) {
      for (const installMode of ['subscription', 'keyonly', 'none'] as const) {
        const o = { authMode, installMode, envKey: 'fake-key', vaultKey: 'fake-vault-key' }
        expect(decideMainAuth(base({ ...o, settingsCredential: 'user settings: env ANTHROPIC_API_KEY' })), `${authMode}/${installMode}`)
          .toEqual(decideMainAuth(base(o)))
      }
    }
  })
})

describe('gather and prepare read the settings for a marked launch only', () => {
  const install = (marked: boolean) => {
    const root = tmp('mauth-s-root-')
    const projectRoot = join(root, 'project')
    mkdirSync(join(projectRoot, 'store'), { recursive: true })
    writeFileSync(join(projectRoot, '.env'), `CLAUDE_CODE_OAUTH_TOKEN=${SELECTED}\n`)
    if (marked) writeFileSync(join(projectRoot, '.env.sub-required'), hex(SELECTED))
    return { root, opts: { projectRoot, mainAgentId: 'm', home: join(root, 'home'), managedSettings: join(root, 'managed', 'managed-settings.json') } }
  }
  // Written out here, not taken from markerSettingsFiles: the real prepare must read exactly these.
  const paths = (o: { projectRoot: string; home: string; managedSettings: string }) => [
    join(o.home, '.claude', 'settings.json'), join(o.home, '.claude', 'remote-settings.json'),
    join(o.projectRoot, '.claude', 'settings.json'), join(o.projectRoot, '.claude', 'settings.local.json'), o.managedSettings,
  ]
  it('without a marker nothing is read: an unreadable user settings file changes nothing', () => {
    const { root, opts } = install(false)
    mkdirSync(join(root, 'home', '.claude', 'settings.json'), { recursive: true })
    expect(gatherMainAuthInputs('shared', null, opts).settingsCredential).toBe('')
    // CONTROL: the same files, marked
    writeFileSync(join(opts.projectRoot, '.env.sub-required'), hex(SELECTED))
    expect(gatherMainAuthInputs('shared', null, opts).settingsCredential).toBe('user settings: unreadable')
  })
  it('a marked prepare stops for each file kind: the file and the key named, no value, nothing written', () => {
    for (let i = 0; i < KINDS.length; i++) {
      const { opts } = install(true)
      put(paths(opts)[i], JSON.stringify({ env: { ANTHROPIC_API_KEY: SECRET } }))
      const store = tmp('mauth-s-store-')
      let err: unknown
      try { prepareMainAuth('shared', null, store, opts) } catch (e) { err = e }
      expect(err, KINDS[i]).toBeInstanceOf(MainAuthMarkedStop)
      const stop = err as InstanceType<typeof MainAuthMarkedStop>
      expect(stop.reason).toBe('marker-settings-credential')
      expect(stop.configured).toBe('shared')
      expect(stop.message).toBe(`main-auth: subscription marker: launch stopped (marker-settings-credential: ${KINDS[i]}: env ANTHROPIC_API_KEY)`)
      expect(stop.message).not.toContain(SECRET)
      expect(stop.detail).toBe(`${KINDS[i]}: env ANTHROPIC_API_KEY`)
      expect(readdirSync(store)).toEqual([])
    }
  })
  it('a marked prepare stops for a managed drop-in file too (the directory next to the managed file)', () => {
    const { root, opts } = install(true)
    put(join(root, 'managed', 'managed-settings.d', '50-team.json'), JSON.stringify({ env: { ANTHROPIC_CUSTOM_HEADERS: SECRET } }))
    let err: unknown
    try { prepareMainAuth('shared', null, tmp('mauth-s-store-'), opts) } catch (e) { err = e }
    expect((err as Error).message).toBe('main-auth: subscription marker: launch stopped (marker-settings-credential: managed settings drop-in: env ANTHROPIC_CUSTOM_HEADERS)')
    expect((err as InstanceType<typeof MainAuthMarkedStop>).detail).toBe('managed settings drop-in: env ANTHROPIC_CUSTOM_HEADERS')
  })
  it('a config dir is read in place of the home: a helper under the home does not stop a plan-token launch, one in the config dir does', () => {
    const { root, opts } = install(true)
    put(join(opts.home, '.claude', 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/false' }))
    const cfg = join(root, 'cfg')
    mkdirSync(cfg)
    expect(prepareMainAuth('plan-token', cfg, tmp('mauth-s-store-'), opts).decision.effective).toBe('marked')
    put(join(cfg, 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/false' }))
    expect(() => prepareMainAuth('plan-token', cfg, tmp('mauth-s-store-'), opts)).toThrow(/\(marker-settings-credential: user settings: apiKeyHelper\)$/)
  })
  it('an earlier stop with a settings credential present names only its own reason', () => {
    const { root, opts } = install(true)
    const own = join(root, 'own')
    put(join(own, 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/false' }))
    expect(gatherMainAuthInputs('own-login', own, opts).settingsCredential).toBe('user settings: apiKeyHelper')
    let err: unknown
    try { prepareMainAuth('own-login', own, tmp('mauth-s-store-'), opts) } catch (e) { err = e }
    expect((err as InstanceType<typeof MainAuthMarkedStop>).reason).toBe('marker-own-login')
    expect((err as Error).message).toBe('main-auth: subscription marker: launch stopped (marker-own-login)')
    expect((err as InstanceType<typeof MainAuthMarkedStop>).detail).toBe('')
  })
  it('settings files of the usual shapes (hooks, permissions, an effort level, a channel allowlist): marked', () => {
    const { opts } = install(true)
    const f = paths(opts)
    put(f[0], JSON.stringify({ env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' }, hooks: {} }))
    put(f[1], '{}')
    put(f[2], JSON.stringify({ permissions: { allow: [] }, env: { ANTHROPIC_API_KEY: '' } }))
    put(f[3], '{}')
    put(f[4], JSON.stringify({ allowedChannelPlugins: [] }))
    const store = tmp('mauth-s-store-')
    const { decision, result } = prepareMainAuth('shared', null, store, opts)
    expect(decision.effective).toBe('marked')
    expect(result).toEqual({ ok: true, failed: [] })
    expect(readFileSync(mainAuthPaths(store).paneAuthPost, 'utf-8').split('\n')[0])
      .toBe('unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL ANTHROPIC_CUSTOM_HEADERS CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY CLAUDE_CODE_USE_MANTLE CLAUDE_CODE_USE_ANTHROPIC_AWS CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD CLAUDE_CONFIG_DIR')
  })
})

describe('stored Claude login (.credentials.json) in the checked config dir', () => {
  const ok = { ok: true as const, token: SELECTED }
  const install = (marked: boolean) => {
    const root = tmp('mauth-s-root-')
    const projectRoot = join(root, 'project')
    mkdirSync(join(projectRoot, 'store'), { recursive: true })
    writeFileSync(join(projectRoot, '.env'), `CLAUDE_CODE_OAUTH_TOKEN=${SELECTED}\n`)
    if (marked) writeFileSync(join(projectRoot, '.env.sub-required'), hex(SELECTED))
    return { root, opts: { projectRoot, mainAgentId: 'm', home: join(root, 'home'), managedSettings: join(root, 'managed', 'managed-settings.json') } }
  }
  const stop = (fn: () => unknown) => {
    let err: unknown
    try { fn() } catch (e) { err = e }
    return err as InstanceType<typeof MainAuthMarkedStop>
  }

  it('storedLoginPresent: absent is no; a file, a directory, a dangling symlink is yes; ENOTDIR is no', () => {
    const home = join(tmp(), 'home')
    mkdirSync(home)
    expect(storedLoginPresent(null, home)).toBe(false)
    const f = join(home, '.claude', '.credentials.json')
    put(f, '{}')
    expect(storedLoginPresent(null, home)).toBe(true)
    rmSync(f)
    mkdirSync(f)
    expect(storedLoginPresent(null, home)).toBe(true)
    rmSync(f, { recursive: true })
    symlinkSync(join(home, 'nowhere'), f)
    expect(storedLoginPresent(null, home)).toBe(true)
    const home2 = tmp()
    writeFileSync(join(home2, '.claude'), 'not a dir')
    expect(storedLoginPresent(null, home2)).toBe(false)
  })
  it('storedLoginPresent: with a cfgDir only that dir counts', () => {
    const root = tmp()
    const home = join(root, 'home')
    const cfg = join(root, 'cfg')
    put(join(home, '.claude', '.credentials.json'), '{}')
    mkdirSync(cfg)
    expect(storedLoginPresent(cfg, home)).toBe(false)
    put(join(cfg, '.credentials.json'), '{}')
    expect(storedLoginPresent(cfg, home)).toBe(true)
  })
  it('storedLoginPresent: any other error counts, since a login cannot be ruled out (a name too long: ENAMETOOLONG)', () => {
    // A path component over NAME_MAX (255) fails lstat with ENAMETOOLONG on Linux and macOS, as root too.
    expect(storedLoginPresent(join(tmp(), 'c'.repeat(300)), join(tmp(), 'home'))).toBe(true)
  })

  it('decideMainAuth: marked stops on a stored login, passes without one', () => {
    const d = decideMainAuth(base({ marker: ok, storedLogin: true }))
    expect(d.effective).toBe('stopped')
    expect(d.conflict).toBe('marker-stored-login')
    expect(decideMainAuth(base({ marker: ok, storedLogin: false })).effective).toBe('marked')
    expect(decideMainAuth(base({ marker: ok })).effective).toBe('marked')
  })
  it('decideMainAuth: without a marker the field changes nothing', () => {
    expect(decideMainAuth(base({ storedLogin: true }))).toEqual(decideMainAuth(base({ storedLogin: false })))
  })
  it('decideMainAuth: an earlier stop wins', () => {
    expect(decideMainAuth(base({ marker: ok, storedLogin: true, cfgKind: 'own-login', cfgDir: '/own' })).conflict).toBe('marker-own-login')
    expect(decideMainAuth(base({ marker: ok, storedLogin: true, settingsCredential: 'x' })).conflict).toBe('marker-settings-credential')
  })

  it('a marked prepare stops on a stored login and writes nothing; without it the launch is marked', () => {
    const { opts } = install(true)
    expect(prepareMainAuth('shared', null, tmp('mauth-s-store-'), opts).decision.effective).toBe('marked')
    put(join(opts.home, '.claude', '.credentials.json'), '{}')
    const store = tmp('mauth-s-store-')
    const err = stop(() => prepareMainAuth('shared', null, store, opts))
    expect(err).toBeInstanceOf(MainAuthMarkedStop)
    expect(err.message.endsWith('(marker-stored-login)')).toBe(true)
    expect(err.reason).toBe('marker-stored-login')
    expect(readdirSync(store)).toEqual([])
  })
  it('a config dir is checked in place of the home', () => {
    const { root, opts } = install(true)
    put(join(opts.home, '.claude', '.credentials.json'), '{}')
    const cfg = join(root, 'cfg')
    mkdirSync(cfg)
    expect(prepareMainAuth('plan-token', cfg, tmp('mauth-s-store-'), opts).decision.effective).toBe('marked')
    put(join(cfg, '.credentials.json'), '{}')
    expect(stop(() => prepareMainAuth('plan-token', cfg, tmp('mauth-s-store-'), opts)).reason).toBe('marker-stored-login')
  })
  it('without a marker file storedLogin is false even when the file exists', () => {
    const { opts } = install(false)
    put(join(opts.home, '.claude', '.credentials.json'), '{}')
    expect(gatherMainAuthInputs('shared', null, opts).storedLogin).toBe(false)
    writeFileSync(join(opts.projectRoot, '.env.sub-required'), hex(SELECTED))
    expect(gatherMainAuthInputs('shared', null, opts).storedLogin).toBe(true)
  })
  it('mainAuthConflictText names the file without a path', () => {
    const t = mainAuthConflictText('marker-stored-login')
    expect(t).toContain('.credentials.json')
    expect(t).not.toContain('/')
  })
})

describe('owner notice of a marked stop', () => {
  const recorder = () => { const calls: string[] = []; return { calls, notify: (t: string) => { calls.push(t) } } }
  const state = (store: string) => JSON.parse(readFileSync(markedStopNoticePath(store), 'utf-8'))

  it('markedStopNotice: launch and respawn wording, reason and detail, no stray slash', () => {
    const store = tmp('mauth-n-')
    const l = markedStopNotice('marker-settings-credential', 'user settings: apiKeyHelper', 'launch')
    const r = markedStopNotice('marker-token', '', 'respawn')
    expect(l).toContain('A fő ügynök nem indult el')
    expect(l).toContain('marker-settings-credential')
    expect(l).toContain('(user settings: apiKeyHelper)')
    expect(r).toContain('újraindítása elmaradt')
    expect(r).toContain('marker-token')
    expect(r).not.toContain('()')
    for (const t of [l, r]) {
      expect(t.replace('channels-failures.log', '')).not.toContain('/')
      expect(t).not.toContain(store)
    }
  })
  it('announceMarkedStop: once per distinct stop', () => {
    const store = tmp('mauth-n-')
    const { calls, notify } = recorder()
    const go = (reason: 'marker-token' | 'marker-api-mode', detail: string) => announceMarkedStop(reason, detail, { where: 'launch', storeDir: store, notify })
    const first = go('marker-token', '')
    expect(calls).toEqual([markedStopNotice('marker-token', '', 'launch')])
    expect(first).toEqual({ notice: calls[0], recorded: true })
    expect(state(store)).toEqual({ reason: 'marker-token', detail: '' })
    expect(go('marker-token', '')).toEqual({ notice: null, recorded: false })
    expect(calls).toHaveLength(1)
    go('marker-token', 'x')
    expect(calls).toHaveLength(2)
    go('marker-api-mode', 'x')
    expect(calls).toHaveLength(3)
  })
  it('a corrupt or wrong-shaped state file is announced', () => {
    for (const bad of ['{', '[]']) {
      const store = tmp('mauth-n-')
      put(markedStopNoticePath(store), bad)
      const { calls, notify } = recorder()
      announceMarkedStop('marker-token', '', { where: 'launch', storeDir: store, notify })
      expect(calls, bad).toHaveLength(1)
      expect(state(store)).toEqual({ reason: 'marker-token', detail: '' })
    }
  })
  it('a notify that throws or rejects goes to onError; the state is still written', async () => {
    const store = tmp('mauth-n-')
    const errs: unknown[] = []
    const r = announceMarkedStop('marker-token', '', { where: 'launch', storeDir: store, notify: () => { throw new Error('boom') }, onError: (e) => errs.push(e) })
    expect(errs).toHaveLength(1)
    expect(r.recorded).toBe(true)
    expect(state(store).reason).toBe('marker-token')
    const store2 = tmp('mauth-n-')
    announceMarkedStop('marker-token', '', { where: 'launch', storeDir: store2, notify: () => Promise.reject(new Error('rej')), onError: (e) => errs.push(e) })
    await new Promise((res) => setTimeout(res, 10))
    expect(errs).toHaveLength(2)
  })
  it('a write that throws: the notice is sent, recorded false, onError called', () => {
    const store = tmp('mauth-n-')
    const { calls, notify } = recorder()
    const errs: unknown[] = []
    const r = announceMarkedStop('marker-token', '', { where: 'launch', storeDir: store, notify, write: () => { throw new Error('ro') }, onError: (e) => errs.push(e) })
    expect(calls).toHaveLength(1)
    expect(r).toEqual({ notice: calls[0], recorded: false })
    expect(errs).toHaveLength(1)
  })
  it('clearMarkedStopNotice removes the file and is quiet without one', () => {
    const store = tmp('mauth-n-')
    put(markedStopNoticePath(store), '{}')
    clearMarkedStopNotice(store)
    expect(existsSync(markedStopNoticePath(store))).toBe(false)
    expect(() => clearMarkedStopNotice(store)).not.toThrow()
  })
  it('prepareMainAuth: a stop keeps the state, a marked launch clears it, then the same stop is announced again', () => {
    const root = tmp('mauth-n-root-')
    const projectRoot = join(root, 'project')
    mkdirSync(join(projectRoot, 'store'), { recursive: true })
    writeFileSync(join(projectRoot, '.env'), `CLAUDE_CODE_OAUTH_TOKEN=${SELECTED}\n`)
    writeFileSync(join(projectRoot, '.env.sub-required'), hex(SELECTED))
    const opts = { projectRoot, mainAgentId: 'm', home: join(root, 'home'), managedSettings: join(root, 'managed', 'managed-settings.json') }
    const store = tmp('mauth-n-store-')
    const { calls, notify } = recorder()
    const stop = () => announceMarkedStop('marker-own-login', '', { where: 'launch', storeDir: store, notify })
    stop()
    const before = readFileSync(markedStopNoticePath(store), 'utf-8')
    expect(() => prepareMainAuth('own-login', join(root, 'own'), store, opts)).toThrow(MainAuthMarkedStop)
    expect(readFileSync(markedStopNoticePath(store), 'utf-8')).toBe(before)
    expect(prepareMainAuth('shared', null, store, opts).decision.effective).toBe('marked')
    expect(existsSync(markedStopNoticePath(store))).toBe(false)
    stop()
    expect(calls).toHaveLength(2)
  })
  it('the notice is attempted before the record is written', () => {
    const store = tmp('mauth-n-')
    let existedAtNotify: boolean | null = null
    const notify = () => { existedAtNotify = existsSync(markedStopNoticePath(store)) }
    announceMarkedStop('marker-token', '', { where: 'launch', storeDir: store, notify })
    expect(existedAtNotify).toBe(false)
    expect(existsSync(markedStopNoticePath(store))).toBe(true)
  })
  it('a throwing onError does not escape', () => {
    const store = tmp('mauth-n-')
    let r: unknown
    expect(() => { r = announceMarkedStop('marker-token', '', { where: 'launch', storeDir: store, notify: () => { throw new Error('n') }, onError: () => { throw new Error('e') } }) }).not.toThrow()
    expect(r).toMatchObject({ recorded: true })
  })
  it('a stop announced at launch is not announced again at respawn', () => {
    const store = tmp('mauth-n-')
    const a = recorder()
    const b = recorder()
    announceMarkedStop('marker-token', 'd', { where: 'launch', storeDir: store, notify: a.notify })
    const second = announceMarkedStop('marker-token', 'd', { where: 'respawn', storeDir: store, notify: b.notify })
    expect(second.notice).toBeNull()
    expect(b.calls).toHaveLength(0)
  })
  const markedInstall = (withMarker: boolean) => {
    const root = tmp('mauth-n-root-')
    const projectRoot = join(root, 'project')
    mkdirSync(join(projectRoot, 'store'), { recursive: true })
    writeFileSync(join(projectRoot, '.env'), `CLAUDE_CODE_OAUTH_TOKEN=${SELECTED}\n`)
    if (withMarker) writeFileSync(join(projectRoot, '.env.sub-required'), hex(SELECTED))
    const opts = { projectRoot, mainAgentId: 'm', home: join(root, 'home'), managedSettings: join(root, 'managed', 'managed-settings.json') }
    const store = tmp('mauth-n-store-')
    announceMarkedStop('marker-own-login', '', { where: 'launch', storeDir: store, notify: () => {} })
    return { opts, store }
  }
  it('prepareMainAuth: marker-write-failed keeps the record', () => {
    const { opts, store } = markedInstall(true)
    const before = readFileSync(markedStopNoticePath(store), 'utf-8')
    mkdirSync(join(mainAuthPaths(store).paneAuth, 'blocker'), { recursive: true })
    let err: unknown
    try { prepareMainAuth('shared', null, store, opts) } catch (e) { err = e }
    expect(err).toBeInstanceOf(MainAuthMarkedStop)
    expect((err as { reason: string }).reason).toBe('marker-write-failed')
    expect(readFileSync(markedStopNoticePath(store), 'utf-8')).toBe(before)
  })
  it('prepareMainAuth: an unmarked launch that is not stopped clears the record', () => {
    const { opts, store } = markedInstall(false)
    expect(existsSync(markedStopNoticePath(store))).toBe(true)
    prepareMainAuth('shared', null, store, opts)
    expect(existsSync(markedStopNoticePath(store))).toBe(false)
  })
  it('storedLoginPresent: an empty cfgDir checks <home>/.claude', () => {
    const home = tmp('mauth-n-home-')
    put(join(home, '.claude', '.credentials.json'), '{}')
    expect(storedLoginPresent('', home)).toBe(true)
    expect(storedLoginPresent('', tmp('mauth-n-home-'))).toBe(false)
  })
  it('markerSettingsFiles: an empty cfgDir lists <home>/.claude', () => {
    const root = tmp('mauth-n-root-')
    const f = markerSettingsFiles(join(root, 'project'), '', join(root, 'home'), join(root, 'managed', 'managed-settings.json'))
    expect(f.find((x) => x.kind === 'user settings')?.path).toBe(join(root, 'home', '.claude', 'settings.json'))
  })
})
