// SUBMARKER1217: the subscription marker (<install>/.env.sub-required). While it exists, the main pane runs on exactly
// the one OAuth token it names, from the install's .env, or it does not start. Throwaway dirs only; nothing here reads
// a live install.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyMainAuth,
  decideMainAuth,
  evaluateSubscriptionMarker,
  hasSubscriptionMarker,
  mainAuthConflictText,
  mainAuthPaths,
  MainAuthMarkedStop,
  prepareMainAuth,
  readSubscriptionMarker,
  subscriptionMarkerPath,
  type MainAuthConflict,
  type MainAuthInputs,
  type SubscriptionMarker,
} from '../web/main-auth.js'

const REPO = process.cwd()
const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const tmp = (p = 'mauth-m-') => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d }

const SELECTED = 'fake-selected-oauth-token'
const OTHER = 'fake-other-oauth-token'
const hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const ENV_OK = `ANTHROPIC_API_KEY=fake-key\nCLAUDE_CODE_OAUTH_TOKEN=${SELECTED}\n`
const ok = (token = SELECTED): SubscriptionMarker => ({ ok: true, token })

// Every marked gather reads throwaway settings paths (the shared root's home and the managed file), never the machine's.
const iso = (root: string) => ({
  projectRoot: root, mainAgentId: 'no-such-agent-mauth', home: join(root, 'home'), managedSettings: join(root, 'no-managed-settings.json'),
})

const base = (o: Partial<MainAuthInputs> = {}): MainAuthInputs => ({
  authMode: 'shared', installMode: 'subscription', vaultKey: '', envKey: '', oauthToken: OTHER,
  cfgKind: 'shared', cfgDir: null, customProvider: false, home: '/home/test', ...o,
})

describe('evaluateSubscriptionMarker', () => {
  it('one plain line whose sha256 is the marker: ok, with that token', () => {
    expect(evaluateSubscriptionMarker(hex(SELECTED), ENV_OK)).toEqual({ ok: true, token: SELECTED })
  })
  it('a marker file with a trailing newline is accepted', () => {
    expect(evaluateSubscriptionMarker(hex(SELECTED) + '\n', ENV_OK)).toEqual({ ok: true, token: SELECTED })
  })
  it('a CRLF .env: one trailing CR is dropped before hashing, and the token has none', () => {
    expect(evaluateSubscriptionMarker(hex(SELECTED), `CLAUDE_CODE_OAUTH_TOKEN=${SELECTED}\r\nX=1\r\n`)).toEqual({ ok: true, token: SELECTED })
  })
  it('a marker that cannot be read is marker-unreadable', () => {
    expect(evaluateSubscriptionMarker(null, ENV_OK)).toEqual({ ok: false, reason: 'marker-unreadable' })
  })
  const bad: Array<[string, string, string]> = [
    ['a marker that is not hex', 'not-a-hash', ENV_OK],
    ['an uppercase hex marker', hex(SELECTED).toUpperCase(), ENV_OK],
    ['an empty marker', '', ENV_OK],
    ['no token line', hex(SELECTED), 'ANTHROPIC_API_KEY=fake-key\n'],
    ['an empty .env', hex(SELECTED), ''],
    ['two plain lines', hex(SELECTED), `CLAUDE_CODE_OAUTH_TOKEN=${SELECTED}\nCLAUDE_CODE_OAUTH_TOKEN=${SELECTED}\n`],
    ['a plain and an export line', hex(SELECTED), `CLAUDE_CODE_OAUTH_TOKEN=${SELECTED}\nexport CLAUDE_CODE_OAUTH_TOKEN=${OTHER}\n`],
    ['only an export line', hex(SELECTED), `export CLAUDE_CODE_OAUTH_TOKEN=${SELECTED}\n`],
    ['a leading space', hex(SELECTED), ` CLAUDE_CODE_OAUTH_TOKEN=${SELECTED}\n`],
    ['a plain line and an indented duplicate', hex(SELECTED), `CLAUDE_CODE_OAUTH_TOKEN=${SELECTED}\n\tCLAUDE_CODE_OAUTH_TOKEN=${OTHER}\n`],
    ['a space before the equals sign', hex(SELECTED), `CLAUDE_CODE_OAUTH_TOKEN =${SELECTED}\n`],
    ['an empty value', hex(''), 'CLAUDE_CODE_OAUTH_TOKEN=\n'],
    ['a value with a space', hex('a b'), 'CLAUDE_CODE_OAUTH_TOKEN=a b\n'],
    ['a value with a tab', hex('a\tb'), 'CLAUDE_CODE_OAUTH_TOKEN=a\tb\n'],
    ['a double-quoted value', hex(`"${SELECTED}"`), `CLAUDE_CODE_OAUTH_TOKEN="${SELECTED}"\n`],
    ['a single-quoted value', hex(`'${SELECTED}'`), `CLAUDE_CODE_OAUTH_TOKEN='${SELECTED}'\n`],
    ['a trailing space', hex(`${SELECTED} `), `CLAUDE_CODE_OAUTH_TOKEN=${SELECTED} \n`],
    ['two trailing CRs', hex(`${SELECTED}\r`), `CLAUDE_CODE_OAUTH_TOKEN=${SELECTED}\r\r\n`],
    ['a hash of another token', hex(OTHER), ENV_OK],
  ]
  for (const [name, marker, env] of bad) {
    it(`${name}: marker-token`, () => {
      expect(evaluateSubscriptionMarker(marker, env)).toEqual({ ok: false, reason: 'marker-token' })
    })
  }
  it('the line form is a rule of its own, not a side effect of the hash: a shifted read that would match is refused', () => {
    // An off-by-prefix read of these lines yields exactly the text whose hash is the marker; only the form rule stops it.
    for (const line of [`export CLAUDE_CODE_OAUTH_TOKEN=${SELECTED}`, ` CLAUDE_CODE_OAUTH_TOKEN=${SELECTED}`]) {
      const shifted = line.slice('CLAUDE_CODE_OAUTH_TOKEN='.length)
      expect(/[\s"']/.test(shifted), line).toBe(false)
      expect(evaluateSubscriptionMarker(hex(shifted), `${line}\n`), line).toEqual({ ok: false, reason: 'marker-token' })
    }
  })
  it('a commented-out token line does not count', () => {
    expect(evaluateSubscriptionMarker(hex(SELECTED), `# CLAUDE_CODE_OAUTH_TOKEN=${OTHER}\n${ENV_OK}`)).toEqual({ ok: true, token: SELECTED })
  })
})

describe('readSubscriptionMarker / hasSubscriptionMarker', () => {
  it('no marker: null, false', () => {
    const root = tmp()
    expect(readSubscriptionMarker(root, ENV_OK)).toBeNull()
    expect(hasSubscriptionMarker(root)).toBe(false)
  })
  it('a regular file is evaluated', () => {
    const root = tmp()
    writeFileSync(subscriptionMarkerPath(root), hex(SELECTED) + '\n')
    expect(subscriptionMarkerPath(root)).toBe(join(root, '.env.sub-required'))
    expect(readSubscriptionMarker(root, ENV_OK)).toEqual({ ok: true, token: SELECTED })
    expect(readSubscriptionMarker(root, `CLAUDE_CODE_OAUTH_TOKEN=${OTHER}\n`)).toEqual({ ok: false, reason: 'marker-token' })
    expect(hasSubscriptionMarker(root)).toBe(true)
  })
  it('a dangling symlink is a marker, and unreadable', () => {
    const root = tmp()
    symlinkSync(join(root, 'nowhere'), subscriptionMarkerPath(root))
    expect(readSubscriptionMarker(root, ENV_OK)).toEqual({ ok: false, reason: 'marker-unreadable' })
    expect(hasSubscriptionMarker(root)).toBe(true)
  })
  it('a symlink to a valid marker file is still unreadable (only a regular file counts)', () => {
    const root = tmp()
    writeFileSync(join(root, 'real'), hex(SELECTED))
    symlinkSync(join(root, 'real'), subscriptionMarkerPath(root))
    expect(readSubscriptionMarker(root, ENV_OK)).toEqual({ ok: false, reason: 'marker-unreadable' })
  })
  it('an lstat error other than ENOENT (the root is a file: ENOTDIR) is a marker, and unreadable', () => {
    const root = join(tmp(), 'a-file')
    writeFileSync(root, 'x')
    expect(readSubscriptionMarker(root, ENV_OK)).toEqual({ ok: false, reason: 'marker-unreadable' })
    expect(hasSubscriptionMarker(root)).toBe(true)
  })
  it('a directory is a marker, and unreadable', () => {
    const root = tmp()
    mkdirSync(subscriptionMarkerPath(root))
    expect(readSubscriptionMarker(root, ENV_OK)).toEqual({ ok: false, reason: 'marker-unreadable' })
    expect(hasSubscriptionMarker(root)).toBe(true)
  })
})

describe('decideMainAuth with a subscription marker', () => {
  const MARKED = {
    configured: 'shared', effective: 'marked', keySource: null, key: '', token: SELECTED,
    postUnset: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS',
      'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE',
      'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CONFIG_DIR'], postExportToken: true,
    stampTarget: null, ledgered: false, conflict: null,
  }
  // a config-dir launch exports its own dir (CFG_ENV, the respawn command): only the shared root's pane drops it
  const MARKED_DIR = { ...MARKED, postUnset: MARKED.postUnset.filter((v) => v !== 'CLAUDE_CONFIG_DIR') }
  it('a valid marker on a shared main: marked, the marker token, no key, nothing stamped', () => {
    expect(decideMainAuth(base({ marker: ok(), envKey: 'fake-key', vaultKey: 'fake-vault-key' }))).toEqual(MARKED)
  })
  it('marked on every install mode and on the isolated and plan-token config dirs (the post-file re-exports)', () => {
    for (const installMode of ['subscription', 'keyonly', 'none'] as const) {
      for (const cfgKind of ['shared', 'isolated', 'plan-token'] as const) {
        expect(decideMainAuth(base({ marker: ok(), installMode, cfgKind, cfgDir: cfgKind === 'shared' ? null : '/cfg' })), `${installMode}/${cfgKind}`).toEqual(cfgKind === 'shared' ? MARKED : MARKED_DIR)
        // the config dir decides, as it decides where the settings were read: no dir, <home>/.claude, the dir dropped
        if (cfgKind !== 'shared') expect(decideMainAuth(base({ marker: ok(), installMode, cfgKind, cfgDir: null })).postUnset).toEqual(MARKED.postUnset)
      }
    }
  })
  const stopped = (o: Partial<MainAuthInputs>, reason: MainAuthConflict, configured: 'shared' | 'api' = 'shared') => {
    expect(decideMainAuth(base(o))).toEqual({
      configured, effective: 'stopped', keySource: null, key: '', token: '', postUnset: [], postExportToken: false,
      stampTarget: null, ledgered: false, conflict: reason,
    })
  }
  it('each stop, with its reason', () => {
    stopped({ marker: { ok: false, reason: 'marker-unreadable' } }, 'marker-unreadable')
    stopped({ marker: { ok: false, reason: 'marker-token' } }, 'marker-token')
    stopped({ marker: ok(), authMode: 'api', vaultKey: 'fake-vault-key' }, 'marker-api-mode', 'api')
    stopped({ marker: ok(), authMode: 'own_team' }, 'marker-api-mode')
    stopped({ marker: ok(), customProvider: true }, 'marker-custom-provider')
    stopped({ marker: ok(), cfgKind: 'own-login', cfgDir: '/own' }, 'marker-own-login')
    stopped({ marker: ok(), envBaseUrl: 'https://proxy.invalid' }, 'marker-base-url')
  })
  it('the order: the marker itself, then the mode, the provider, the login, the endpoint', () => {
    stopped({ marker: { ok: false, reason: 'marker-token' }, authMode: 'api', customProvider: true }, 'marker-token', 'api')
    stopped({ marker: ok(), authMode: 'api', customProvider: true, cfgKind: 'own-login' }, 'marker-api-mode', 'api')
    stopped({ marker: ok(), customProvider: true, cfgKind: 'own-login', envBaseUrl: 'x' }, 'marker-custom-provider')
    stopped({ marker: ok(), cfgKind: 'own-login', envBaseUrl: 'x' }, 'marker-own-login')
  })
  it('a blank ANTHROPIC_BASE_URL is no endpoint', () => {
    expect(decideMainAuth(base({ marker: ok(), envBaseUrl: '   ' }))).toEqual(MARKED)
  })
  it('without a marker nothing changes: null, absent and an env base URL give the same decision, never an export', () => {
    for (const authMode of ['shared', 'api', 'own_team'] as const) {
      for (const installMode of ['subscription', 'keyonly', 'none'] as const) {
        for (const cfgKind of ['shared', 'isolated', 'plan-token', 'own-login'] as const) {
          for (const customProvider of [false, true]) {
            const o = { authMode, installMode, cfgKind, customProvider, cfgDir: cfgKind === 'shared' ? null : '/cfg', vaultKey: 'fake-vault-key', envKey: 'fake-env-key' }
            const absent = decideMainAuth(base(o))
            expect(decideMainAuth(base({ ...o, marker: null })), JSON.stringify(o)).toEqual(absent)
            expect(decideMainAuth(base({ ...o, marker: null, envBaseUrl: 'https://proxy.invalid' })), JSON.stringify(o)).toEqual(absent)
            expect(absent.postExportToken).toBe(false)
            expect(['marked', 'stopped']).not.toContain(absent.effective)
          }
        }
      }
    }
  })
  it('every stop reason has an owner-facing text without a value', () => {
    for (const r of ['marker-unreadable', 'marker-token', 'marker-api-mode', 'marker-own-login', 'marker-custom-provider', 'marker-base-url', 'marker-settings-credential'] as const) {
      const text = mainAuthConflictText(r)
      expect(text, r).toMatch(/subscription marker/)
      expect(text, r).not.toContain(SELECTED)
    }
  })
})

describe('applyMainAuth for a marked launch', () => {
  it('marked: the pane-auth exports the token, the post-file unsets the rest and exports it again, 0600', () => {
    const store = tmp()
    const p = mainAuthPaths(store)
    const r = applyMainAuth(decideMainAuth(base({ marker: ok() })), p, new Date('2026-12-17T18:00:00Z'))
    expect(r).toEqual({ ok: true, failed: [] })
    expect(readFileSync(p.paneAuth, 'utf-8')).toBe(`export CLAUDE_CODE_OAUTH_TOKEN='${SELECTED}'\n`)
    expect(readFileSync(p.paneAuthPost, 'utf-8')).toBe(
      `unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL ANTHROPIC_CUSTOM_HEADERS CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY CLAUDE_CODE_USE_MANTLE CLAUDE_CODE_USE_ANTHROPIC_AWS CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD CLAUDE_CONFIG_DIR\n`
      + `export CLAUDE_CODE_OAUTH_TOKEN='${SELECTED}'\n`)
    expect(statSync(p.paneAuth).mode & 0o777).toBe(0o600)
    expect(statSync(p.paneAuthPost).mode & 0o777).toBe(0o600)
    const launched = JSON.parse(readFileSync(p.launched, 'utf-8'))
    expect(launched).toMatchObject({ configured: 'shared', effective: 'marked', conflict: null, stampTarget: null })
    expect(JSON.stringify(launched)).not.toContain(SELECTED)
  })
  it('a quote in a token is quoted for the shell (the marker rules refuse it before this, the writer is safe anyway)', () => {
    const store = tmp()
    const p = mainAuthPaths(store)
    applyMainAuth({ ...decideMainAuth(base({ marker: ok() })), token: "a'b" }, p)
    expect(readFileSync(p.paneAuthPost, 'utf-8')).toContain(`export CLAUDE_CODE_OAUTH_TOKEN='a'\\''b'\n`)
  })
  it('stopped: nothing is written or changed, not ok, no failed step', () => {
    const store = tmp()
    const p = mainAuthPaths(store)
    writeFileSync(p.paneAuth, 'previous pane-auth\n', { mode: 0o600 })
    writeFileSync(p.paneAuthPost, 'previous post\n', { mode: 0o600 })
    writeFileSync(p.launched, '{"effective":"subscription"}\n', { mode: 0o600 })
    writeFileSync(p.ledger, '[{"target":"/x/.claude.json","hash":"h"}]\n', { mode: 0o600 })
    const before = readdirSync(store).sort().map((f) => [f, readFileSync(join(store, f), 'utf-8')])
    const r = applyMainAuth(decideMainAuth(base({ marker: { ok: false, reason: 'marker-token' } })), p)
    expect(r).toEqual({ ok: false, failed: [] })
    expect(readdirSync(store).sort().map((f) => [f, readFileSync(join(store, f), 'utf-8')])).toEqual(before)
  })
  it('marked, but a credential file cannot be written: not ok, and no launched record (it would describe a refused launch)', () => {
    const store = tmp()
    const p = mainAuthPaths(store)
    mkdirSync(join(p.paneAuth, 'blocker'), { recursive: true }) // the pane-auth path is a non-empty directory
    const r = applyMainAuth(decideMainAuth(base({ marker: ok() })), p)
    expect(r.ok).toBe(false)
    expect(r.failed).toContain('pane-auth')
    expect(existsSync(p.launched)).toBe(false)
    // CONTROL: an unmarked launch with the same failure still records itself, as before
    applyMainAuth(decideMainAuth(base()), p)
    expect(existsSync(p.launched)).toBe(true)
  })
  it('unmarked post-file stays exactly what it was: one unset line, no export', () => {
    const store = tmp()
    const p = mainAuthPaths(store)
    applyMainAuth(decideMainAuth(base()), p)
    expect(readFileSync(p.paneAuthPost, 'utf-8')).toBe('unset ANTHROPIC_API_KEY\n')
    applyMainAuth(decideMainAuth(base({ installMode: 'keyonly', envKey: 'fake-key' })), p)
    expect(readFileSync(p.paneAuthPost, 'utf-8')).toBe('')
  })
  it('EXECUTED: pane-auth, then a config branch that exports another token and sets the rest, then the post-file', () => {
    const store = tmp()
    const p = mainAuthPaths(store)
    applyMainAuth(decideMainAuth(base({ marker: ok() })), p)
    const script = [
      '. "$1"',
      `export CLAUDE_CODE_OAUTH_TOKEN='${OTHER}' ANTHROPIC_API_KEY=fake-key ANTHROPIC_AUTH_TOKEN=fake-auth ANTHROPIC_BASE_URL=https://proxy.invalid`,
      'export CLAUDE_CODE_USE_BEDROCK=1 CLAUDE_CODE_USE_VERTEX=1 CLAUDE_CODE_USE_FOUNDRY=1 CLAUDE_CODE_USE_MANTLE=1',
      'export CLAUDE_CODE_USE_ANTHROPIC_AWS=1 CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD=1',
      "export ANTHROPIC_CUSTOM_HEADERS='X-Test: fake' CLAUDE_CONFIG_DIR=/inherited/cfg",
      '. "$2"',
      'printf "%s|%s|%s|%s" "$CLAUDE_CODE_OAUTH_TOKEN" "${ANTHROPIC_API_KEY-unset}" "${ANTHROPIC_AUTH_TOKEN-unset}" "${ANTHROPIC_BASE_URL-unset}"',
      'printf "|%s|%s|%s" "${CLAUDE_CODE_USE_BEDROCK-unset}" "${CLAUDE_CODE_USE_VERTEX-unset}" "${CLAUDE_CODE_USE_FOUNDRY-unset}"',
      'printf "|%s|%s|%s" "${CLAUDE_CODE_USE_MANTLE-unset}" "${CLAUDE_CODE_USE_ANTHROPIC_AWS-unset}" "${CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD-unset}"',
      'printf "|%s|%s" "${ANTHROPIC_CUSTOM_HEADERS-unset}" "${CLAUDE_CONFIG_DIR-unset}"',
    ].join('\n')
    const out = execFileSync('/bin/bash', ['-c', script, 'bash', p.paneAuth, p.paneAuthPost], { encoding: 'utf-8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } })
    expect(out).toBe(`${SELECTED}|unset|unset|unset|unset|unset|unset|unset|unset|unset|unset|unset`)
  })
  it('EXECUTED, a config-dir launch: the dir it exports stays, the custom headers go', () => {
    const store = tmp()
    const p = mainAuthPaths(store)
    applyMainAuth(decideMainAuth(base({ marker: ok(), cfgKind: 'isolated', cfgDir: '/cfg' })), p)
    const script = ['. "$1"', "export CLAUDE_CONFIG_DIR=/cfg ANTHROPIC_CUSTOM_HEADERS='X-Test: fake'", '. "$2"',
      'printf "%s|%s|%s" "$CLAUDE_CODE_OAUTH_TOKEN" "${CLAUDE_CONFIG_DIR-unset}" "${ANTHROPIC_CUSTOM_HEADERS-unset}"'].join('\n')
    const out = execFileSync('/bin/bash', ['-c', script, 'bash', p.paneAuth, p.paneAuthPost], { encoding: 'utf-8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } })
    expect(out).toBe(`${SELECTED}|/cfg|unset`)
  })
})

describe('prepareMainAuth on a marked install', () => {
  const install = (marker: string | null, env: string) => {
    const root = tmp('mauth-root-')
    mkdirSync(join(root, 'store'))
    writeFileSync(join(root, '.env'), env)
    if (marker !== null) writeFileSync(join(root, '.env.sub-required'), marker)
    return root
  }
  it('a stop is thrown with its reason and nothing is written', () => {
    const cases: Array<[string | null, string, MainAuthConflict]> = [
      [hex(OTHER), ENV_OK, 'marker-token'],
      ['', ENV_OK, 'marker-token'],
      [hex(SELECTED), `${ENV_OK}ANTHROPIC_BASE_URL=https://proxy.invalid\n`, 'marker-base-url'],
    ]
    for (const [marker, env, reason] of cases) {
      const root = install(marker, env)
      const store = tmp('mauth-store-')
      let err: unknown
      try { prepareMainAuth('shared', null, store, iso(root)) } catch (e) { err = e }
      expect(err, reason).toBeInstanceOf(MainAuthMarkedStop)
      expect((err as MainAuthMarkedStop).code).toBe('marked-stop')
      expect((err as MainAuthMarkedStop).reason).toBe(reason)
      expect((err as MainAuthMarkedStop).configured).toBe('shared')
      expect((err as Error).message).not.toContain(SELECTED)
      expect(readdirSync(store)).toEqual([])
    }
  })
  it('marked, but a credential file cannot be written: marker-write-failed, with the failed steps and no value', () => {
    const root = install(hex(SELECTED), ENV_OK)
    const store = tmp('mauth-store-')
    mkdirSync(join(mainAuthPaths(store).paneAuth, 'blocker'), { recursive: true })
    let err: unknown
    try { prepareMainAuth('shared', null, store, iso(root)) } catch (e) { err = e }
    expect(err).toBeInstanceOf(MainAuthMarkedStop)
    expect((err as MainAuthMarkedStop).reason).toBe('marker-write-failed')
    expect((err as Error).message).toContain('pane-auth')
    expect((err as MainAuthMarkedStop).detail).toMatch(/^pane-auth(,|$)/)
    expect((err as Error).message).toBe(`main-auth: subscription marker: launch stopped (marker-write-failed: ${(err as MainAuthMarkedStop).detail})`)
    expect((err as Error).message).not.toContain(SELECTED)
    expect(existsSync(mainAuthPaths(store).launched)).toBe(false)
  })
  it('own-login config dir: stopped', () => {
    const root = install(hex(SELECTED), ENV_OK)
    const store = tmp('mauth-store-')
    expect(() => prepareMainAuth('own-login', '/own', store, iso(root))).toThrow(/marker-own-login/)
    expect(readdirSync(store)).toEqual([])
  })
  it('a valid marker: marked, applied into the given store', () => {
    const root = install(hex(SELECTED) + '\n', ENV_OK)
    const store = tmp('mauth-store-')
    const { decision, result } = prepareMainAuth('plan-token', '/cfg', store, iso(root))
    expect(decision.effective).toBe('marked')
    expect(result).toEqual({ ok: true, failed: [] })
    expect(readFileSync(mainAuthPaths(store).paneAuthPost, 'utf-8')).toContain(`export CLAUDE_CODE_OAUTH_TOKEN='${SELECTED}'`)
  })
  it('no marker: prepareMainAuth decides as before (no stop, no export)', () => {
    const root = install(null, ENV_OK)
    const store = tmp('mauth-store-')
    const { decision } = prepareMainAuth('shared', null, store, iso(root))
    expect(['marked', 'stopped']).not.toContain(decision.effective)
    expect(decision.postExportToken).toBe(false)
  })
})

// The helper the shell launchers call, RUN against a stub dist that throws the stop (the shape prepareMainAuth throws).
const STUB_STOP = `export const cfgKindFromHelperMode = () => 'shared'
export function prepareMainAuth() {
  const e = new Error('main-auth: subscription marker: launch stopped (' + process.env.STUB_REASON + ')')
  e.code = 'marked-stop'; e.reason = process.env.STUB_REASON; e.configured = process.env.STUB_CONFIGURED
  throw e
}
`
describe('scripts/main-agent-auth.mjs: the stop line', () => {
  const run = (configured: string, reason: string) => {
    const root = tmp('mauth-root-')
    mkdirSync(join(root, 'scripts'))
    copyFileSync(join(REPO, 'scripts', 'main-agent-auth.mjs'), join(root, 'scripts', 'main-agent-auth.mjs'))
    mkdirSync(join(root, 'dist', 'web'), { recursive: true })
    writeFileSync(join(root, 'dist', 'web', 'main-auth.js'), STUB_STOP)
    return execFileSync('/bin/bash', ['-c', 'MARVEEN_CONTRACT_FD=3 node "$1" "" "" 3>&1 1>/dev/null 2>"$2"; echo "rc=$?"', 'bash', join(root, 'scripts', 'main-agent-auth.mjs'), join(root, 'err.log')],
      { encoding: 'utf-8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', STUB_REASON: reason, STUB_CONFIGURED: configured } })
      + readFileSync(join(root, 'err.log'), 'utf-8')
  }
  it('shared: one stopped line with the reason on fd 3, exit 0, one stderr line', () => {
    expect(run('shared', 'marker-token')).toBe('main-auth\tshared\tstopped\tmarker-token\t-\nrc=0\nmain-agent-auth: subscription marker: launch stopped (marker-token)\n')
  })
  it('api: the configured side is kept', () => {
    expect(run('api', 'marker-api-mode')).toMatch(/^main-auth\tapi\tstopped\tmarker-api-mode\t-\nrc=0\n/)
  })
})

describe('scripts/main-agent-auth.mjs: the owner notice on a stop', () => {
  const stub = (notifyBody: string, announceBody = "opts.notify('TEXT-' + reason)") => `export const cfgKindFromHelperMode = () => 'shared'
import { appendFileSync } from 'node:fs'
const log = (o) => appendFileSync(process.env.STUB_NOTICE_LOG, JSON.stringify(o) + '\\n')
export function prepareMainAuth() {
  const e = new Error('stop')
  e.code = 'marked-stop'; e.reason = process.env.STUB_REASON; e.configured = 'shared'
  if (process.env.STUB_DETAIL) e.detail = process.env.STUB_DETAIL
  throw e
}
export function announceMarkedStop(reason, detail, opts) { log({ fn: 'announce', reason, detail, where: opts.where }); ${announceBody} }
export function defaultMarkedStopNotifier(t) { ${notifyBody} }
`
  const run = (src: string, env: Record<string, string> = {}) => {
    const root = tmp('mauth-root-')
    mkdirSync(join(root, 'scripts'))
    copyFileSync(join(REPO, 'scripts', 'main-agent-auth.mjs'), join(root, 'scripts', 'main-agent-auth.mjs'))
    mkdirSync(join(root, 'dist', 'web'), { recursive: true })
    writeFileSync(join(root, 'dist', 'web', 'main-auth.js'), src)
    const logFile = join(root, 'notice.log')
    const t0 = Date.now()
    const out = execFileSync('/bin/bash', ['-c', 'MARVEEN_CONTRACT_FD=3 node "$1" "" "" 3>&1 1>/dev/null 2>"$2"; echo "rc=$?"', 'bash', join(root, 'scripts', 'main-agent-auth.mjs'), join(root, 'err.log')],
      { encoding: 'utf-8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', STUB_REASON: 'marker-token', STUB_NOTICE_LOG: logFile, ...env } })
    const lines = existsSync(logFile) ? readFileSync(logFile, 'utf-8').trimEnd().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
    return { out, err: readFileSync(join(root, 'err.log'), 'utf-8'), lines, ms: Date.now() - t0 }
  }
  const CONTRACT = 'main-auth\tshared\tstopped\tmarker-token\t-\nrc=0\n'
  const logNotify = "log({ fn: 'notify', text: t })"
  const STOP = 'main-agent-auth: subscription marker: launch stopped (marker-token)'

  it('announces once with where=launch and sends through the default notifier', () => {
    const r = run(stub(logNotify))
    expect(r.out).toBe(CONTRACT)
    expect(r.err).toBe('main-agent-auth: subscription marker: launch stopped (marker-token)\n')
    expect(r.lines).toEqual([{ fn: 'announce', reason: 'marker-token', detail: '', where: 'launch' }, { fn: 'notify', text: 'TEXT-marker-token' }])
  })
  it('passes the stop detail on', () => {
    const r = run(stub(logNotify), { STUB_DETAIL: 'user settings: apiKeyHelper' })
    expect(r.lines[0]).toEqual({ fn: 'announce', reason: 'marker-token', detail: 'user settings: apiKeyHelper', where: 'launch' })
  })
  it('a stub without announceMarkedStop: no notice failure line', () => {
    const r = run(STUB_STOP)
    expect(r.out).toBe(CONTRACT)
    expect(r.err).not.toContain('owner notice failed')
  })
  it('a notifier that never settles is capped by the timeout', () => {
    const r = run(stub('return new Promise(() => {})'), { MARVEEN_MAIN_AUTH_NOTICE_TIMEOUT_MS: '300' })
    expect(r.out).toBe(CONTRACT)
    expect(r.ms).toBeLessThan(5000)
  })
  it('a rejecting notifier is reported on stderr, exit 0', () => {
    const r = run(stub("return Promise.reject(new Error('boom'))"))
    expect(r.out).toBe(CONTRACT)
    expect(r.err).toContain('main-agent-auth: owner notice failed (')
    expect(r.err.split('\n')[0]).toBe(STOP)
  })
  it('a throwing announceMarkedStop is reported on stderr, exit 0', () => {
    const r = run(stub(logNotify, "throw new Error('kaboom')"))
    expect(r.out).toBe(CONTRACT)
    expect(r.err).toContain('owner notice failed')
    expect(r.err.split('\n')[0]).toBe(STOP)
  })
  const ANNOUNCE = { fn: 'announce', reason: 'marker-token', detail: '', where: 'launch' }
  const count = (s: string, sub: string) => s.split(sub).length - 1
  const LATE = "return new Promise((res) => setTimeout(() => { log({ fn: 'sent-late' }); res() }, 400))"
  it('the notifier starts before announceMarkedStop returns', () => {
    const r = run(stub(logNotify, "opts.notify('TEXT-' + reason); log({ fn: 'after-notify' })"))
    expect(r.lines).toEqual([ANNOUNCE, { fn: 'notify', text: 'TEXT-marker-token' }, { fn: 'after-notify' }])
  })
  it('an onError from announceMarkedStop is one stderr line after the stop line', () => {
    const r = run(stub(logNotify, "opts.notify('TEXT-' + reason); opts.onError(new Error('write-x'))"))
    expect(r.out).toBe(CONTRACT)
    expect(r.err.split('\n')[0]).toBe(STOP)
    expect(count(r.err, 'owner notice failed (write-x)')).toBe(1)
  })
  it('a rejection seen by both onError and the wait is written once', () => {
    const r = run(stub("return Promise.reject(new Error('boom'))", "const p = opts.notify('TEXT-' + reason); p.then(undefined, opts.onError)"))
    expect(count(r.err, 'owner notice failed (boom)')).toBe(1)
  })
  it('a timeout leaves a stderr line', () => {
    const r = run(stub('return new Promise(() => {})'), { MARVEEN_MAIN_AUTH_NOTICE_TIMEOUT_MS: '300' })
    expect(r.err).toContain('main-agent-auth: owner notice timed out after 300 ms')
    expect(r.out).toBe(CONTRACT)
  })
  it('an out-of-range timeout falls back to the default and the send is still awaited', () => {
    for (const v of ['Infinity', '99999999999', '0', '-1', '0.5', 'abc']) {
      const r = run(stub(LATE), { MARVEEN_MAIN_AUTH_NOTICE_TIMEOUT_MS: v })
      expect(r.lines).toContainEqual({ fn: 'sent-late' })
      expect(r.err).not.toContain('TimeoutOverflowWarning')
      expect(r.err).not.toContain('timed out')
    }
  })
  it('two distinct errors are each written once', () => {
    const r = run(stub("return Promise.reject(new Error('boom'))", "const p = opts.notify('TEXT-' + reason); p.then(undefined, opts.onError); opts.onError(new Error('write-x'))"))
    expect(count(r.err, 'owner notice failed (boom)')).toBe(1)
    expect(count(r.err, 'owner notice failed (write-x)')).toBe(1)
    expect(r.out).toBe(CONTRACT)
    expect(r.err.split('\n')[0]).toBe(STOP)
  })
  it('a delayed notifier is awaited before exit', () => {
    const r = run(stub(LATE))
    expect(r.lines).toContainEqual({ fn: 'sent-late' })
  })
  it('a suppressed repeat does not wait', () => {
    const r = run(stub('return new Promise(() => {})', ''))
    expect(r.err).toBe(STOP + '\n')
    expect(r.lines).toEqual([ANNOUNCE])
    expect(r.ms).toBeLessThan(5000)
  })
})
