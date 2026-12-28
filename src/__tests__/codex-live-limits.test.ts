import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { appendFileSync, chmodSync, renameSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'

const f = vi.hoisted(() => ({ root: '', home: '', bin: '', scratch: '', workspace: '', override: '', exdev: false, opens: 0 }))
// Restricted runners cannot stat every ancestor of the checkout. Model those
// ancestors as plain directories; real files, links and child processes below.
vi.mock('node:fs', async orig => {
  const fs = await orig<typeof import('node:fs')>()
  const virtual = (path: string) => f.root && (path === f.root || path.startsWith(f.root + sep) || f.root.startsWith(path + sep))
  const native = (path: string) => virtual(path) ? resolve(path) : fs.realpathSync.native(path)
  // A hard link across filesystems (e.g. Linux tmpfs /tmp) fails with EXDEV; the read must not depend on one.
  const linkSync = (a: string, b: string) => { if (f.exdev) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); return fs.linkSync(a, b) }
  // Counts real rollout stream opens, so the cache can be checked by what it avoids.
  const createReadStream = (...args: any[]) => { f.opens++; return (fs.createReadStream as any)(...args) }
  return { ...fs, linkSync, createReadStream, realpathSync: Object.assign((p: string) => fs.realpathSync(p), { native }),
    lstatSync: (p: string) => f.root && f.root.startsWith(p + sep) ? { isSymbolicLink: () => false } : fs.lstatSync(p) }
})
vi.mock('node:os', async orig => {
  const os = await orig<typeof import('node:os')>()
  return { ...os, tmpdir: () => f.scratch || os.tmpdir() }
})
vi.mock('../web/agent-config.js', () => ({
  get AGENTS_BASE_DIR() { return f.workspace },
  listAgentNames: () => ['demo'], listAllAgentNames: () => ['demo'],
  readAgentEngineConfigSafe: (agent: string) => agent === 'demo'
    ? { engine: 'codex', codexConfigDir: f.home, codexBinary: f.override || undefined }
    : { engine: 'claude', codexConfigDir: null },
}))
vi.mock('../web/codex-cli.js', () => ({ resolveCodexBin: () => ({ bin: f.bin }) }))
vi.mock('../web/token-usage.js', () => ({}))
vi.mock('../web/claude-plans.js', () => ({}))
vi.mock('../web/http-helpers.js', () => ({ json: (res: { data?: unknown }, data: unknown) => { res.data = data } }))
const { refreshCodexLimits, sweepCodexQuotaScratch, startCodexQuotaScratchSweep } = await import('../web/codex-live-limits.js')
const { getCodexLimits, findRolloutFiles } = await import('../web/codex-usage.js')
const { tryHandleTokenUsage } = await import('../web/routes/token-usage.js')

const auth = () => join(f.home, 'auth.json')
const quotaRoot = () => join(f.scratch, 'marveen-codex-quota')
// Positive sweep tests set the mode themselves: the root must be exactly 0700.
const makeRoot = () => { mkdirSync(quotaRoot(), { recursive: true, mode: 0o700 }); chmodSync(quotaRoot(), 0o700); return quotaRoot() }
let AUTH = ''
const marker = () => join(f.root, 'called')
function fake(action = '', result = '{"id":2,"result":{"rateLimits":{"planType":"team","primary":{"usedPercent":0,"windowDurationMins":300,"resetsAt":4000000000},"secondary":{"usedPercent":25.5,"windowDurationMins":10080,"resetsAt":1}}}}') {
  writeFileSync(f.bin, `#!/bin/sh
set -eu
[ "$#" = 1 ] && [ "$1" = app-server ] || exit 1
echo start >> "${marker()}"
[ "$CODEX_HOME" = "$HOME" ] && [ "$HOME" = "$PWD" ] || exit 2
[ -f auth.json ] && [ ! -L auth.json ] || exit 3
[ ! -e config.toml ] && [ ! -e hooks.json ] && [ ! -e plugins ] && [ ! -e .codex ] || exit 4
[ -z "\${OPENAI_API_KEY-}\${NODE_OPTIONS-}\${OPENAI_BASE_URL-}" ] || exit 5
read -r line
case "$line" in *'"method":"initialize"'*'"clientInfo"'*'"version"'*) ;; *) exit 6;; esac
echo '{"method":"notice"}'
echo '{"id":1,"result":{}}'
read -r line
case "$line" in *'"method":"initialized"'*) ;; *) exit 7;; esac
read -r line
case "$line" in *'"method":"account/rateLimits/read"'*) ;; *) exit 8;; esac
${action}
echo '${result}'
if read -r extra; then echo extra >> "${marker()}"; fi
`, { mode: 0o700 })
}
beforeEach(() => {
  // The shell reports $PWD resolved; the root must already be the real path (macOS: /var -> /private/var).
  f.root = realpathSync.native(mkdtempSync(join(tmpdir(), 'quota-test-')))
  f.home = join(f.root, 'home')
  f.bin = join(f.root, 'fake')
  f.scratch = join(f.root, 'scratch')
  f.workspace = join(f.root, 'agents')
  f.override = ''
  for (const dir of [f.home, f.workspace, f.scratch, join(f.home,'sessions'), join(f.home,'plugins')]) mkdirSync(dir)
  for (const file of ['config.toml','hooks.json']) writeFileSync(join(f.home, file), 'fixture')
  AUTH = loginFixture({ exp: 4102444800 })
  writeFileSync(auth(), AUTH)
  writeFileSync(join(f.home,'sessions','rollout-test.jsonl'), JSON.stringify({
    timestamp: '2020-01-01T00:00:00Z', payload: { rate_limits: { primary: { window_minutes: 300, used_percent: 8 } } },
  }))
  vi.stubEnv('OPENAI_API_KEY', 'fixture')
  vi.stubEnv('OPENAI_BASE_URL', 'fixture')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  const root = f.root
  f.root = f.scratch = ''
  rmSync(root, { recursive: true, force: true })
})

it('only POST runs the isolated server and returns the live timestamp', async () => {
  fake()
  async function route(method: string) {
    const res: { data?: unknown } = {}
    await tryHandleTokenUsage({ method, res, auth: { kind: 'session' }, path: '/api/token-usage/codex-limits' } as never)
    return res.data
  }
  expect(await route('GET')).toMatchObject([{ stale: true, readAt: 1577836800 }])
  expect(existsSync(marker())).toBe(false)
  const start = Math.floor(Date.now()/1000)
  const rows = await route('POST') as any[]
  expect(rows).toMatchObject([{ source: 'live', stale: false, planType: 'team',
    windows: [{ usedPercent: 0, windowMinutes: 300, expired: false }, { usedPercent: 25.5, windowMinutes: 10080, expired: true }] }])
  expect(rows[0].readAt).toBeGreaterThanOrEqual(start)
  expect(readFileSync(marker(), 'utf8')).toBe('start\n')
  expect(readdirSync(quotaRoot())).toEqual([])
})

const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`
// A full login with the fields the CLI never needs (API key, unknown keys) so the allowlist is tested.
const loginFixture = (claims: object, lastRefresh: string = new Date().toISOString()) => JSON.stringify({
  auth_mode: 'chatgpt', OPENAI_API_KEY: 'sk-fixture-secret', unknown_top: 'drop-me',
  tokens: { id_token: jwt({ email: 'fixture@example.invalid' }), access_token: jwt(claims), refresh_token: 'keep-me',
    account_id: 'acc-fixture', unknown_token: 'drop-me' },
  last_refresh: lastRefresh,
})
const login = (exp: number, lastRefresh = new Date().toISOString()) => loginFixture({ exp }, lastRefresh)
const soon = () => Math.floor(Date.now() / 1000) + 120
const later = () => Math.floor(Date.now() / 1000) + 86400

it.each(['printf \'{"tokens":"updated"}\' > auth.json', 'printf \'{"tokens":"updated"}\' > next && mv next auth.json', "printf '{\"tok' > auth.json"])(
  'never writes back what the CLI does to its copy: %s', async action => {
    fake(action)
    expect(await refreshCodexLimits()).toMatchObject([{ source: 'live' }])
    expect(readFileSync(auth(), 'utf8')).toBe(AUTH)
    expect(readdirSync(quotaRoot())).toEqual([])
  })

it.each([
  ['access token about to expire', () => login(soon())],
  ['old last_refresh', () => login(later(), '2020-01-01T00:00:00Z')],
])('skips the live read and shows the rollout value: %s', async (_name, content) => {
  writeFileSync(auth(), content())
  fake()
  expect(await refreshCodexLimits()).toMatchObject([{ source: 'fallback', liveError: 'login_expiring', readAt: 1577836800 }])
  expect(existsSync(marker())).toBe(false)
})

it('keeps a young private copy at the first sweep and removes it once the clock has advanced', () => {
  const root = makeRoot()
  const dir = join(root, 'q-young1')
  mkdirSync(dir)
  const now = Date.now()
  sweepCodexQuotaScratch(root, now)
  expect(existsSync(dir)).toBe(true)
  sweepCodexQuotaScratch(root, now + 61_000)
  expect(existsSync(dir)).toBe(false)
})

it('repeats the start sweep once, after the 60 s guard, and never keeps the process alive', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
  makeRoot()
  const dir = join(quotaRoot(), 'q-young2')
  mkdirSync(dir)
  startCodexQuotaScratchSweep()
  expect(existsSync(dir)).toBe(true)
  vi.advanceTimersByTime(119_000)
  expect(existsSync(dir)).toBe(true)
  vi.advanceTimersByTime(2_000)
  expect(existsSync(dir)).toBe(false)
})

it('removes only old copies inside its own root, never unrelated or legacy directories', () => {
  const root = makeRoot()
  for (const name of ['q-abc123', 'q-new456', 'keep-me']) mkdirSync(join(root, name))
  for (const name of ['q-abc123', 'keep-me']) utimesSync(join(root, name), new Date(0), new Date(0))
  // Outside the root: same copy-shaped name and an old legacy name.
  for (const name of ['q-abc123', 'marveen-quota-abc123']) { mkdirSync(join(f.scratch, name)); utimesSync(join(f.scratch, name), new Date(0), new Date(0)) }
  sweepCodexQuotaScratch(root)
  expect(readdirSync(root).sort()).toEqual(['keep-me', 'q-new456'])
  expect(readdirSync(f.scratch).sort()).toEqual(['marveen-codex-quota', 'marveen-quota-abc123', 'q-abc123'])
})

it.each([
  ['a symlink in its place', () => symlinkSync(f.home, quotaRoot())],
  ['a mode other than 0700 (0755)', () => { mkdirSync(quotaRoot()); chmodSync(quotaRoot(), 0o755) }],
  ['a mode other than 0700 (0500)', () => { mkdirSync(quotaRoot()); chmodSync(quotaRoot(), 0o500) }],
  ['a root inside an agent workspace', () => { f.scratch = f.workspace }],
])('refuses an unsafe private root: %s', async (_name, setup) => {
  setup()
  fake()
  expect(await refreshCodexLimits()).toMatchObject([{ source: 'fallback', liveError: 'unsafe' }])
  expect(existsSync(marker())).toBe(false)
})

it('gives the CLI only the allowlisted fields, without refresh token or API key', async () => {
  const original = loginFixture({ exp: later() })
  writeFileSync(auth(), original)
  fake(`cp auth.json "${join(f.root, 'seen')}"`)
  expect(await refreshCodexLimits()).toMatchObject([{ source: 'live' }])
  const src = JSON.parse(original)
  const seenText = readFileSync(join(f.root, 'seen'), 'utf8')
  expect(JSON.parse(seenText)).toEqual({ auth_mode: src.auth_mode,
    tokens: { id_token: src.tokens.id_token, access_token: src.tokens.access_token, refresh_token: '', account_id: src.tokens.account_id },
    last_refresh: src.last_refresh })
  for (const secret of ['keep-me', 'sk-fixture-secret', 'drop-me']) expect(seenText).not.toContain(secret)
  expect(readFileSync(auth(), 'utf8')).toBe(original)
})

it('uses the newest reading across rollout files, not the first by mtime', async () => {
  const sessions = join(f.home, 'sessions')
  const copied = join(sessions, 'rollout-copied.jsonl')
  writeFileSync(copied, JSON.stringify({ timestamp: '2020-06-01T00:00:00Z', payload: { rate_limits: { primary: { window_minutes: 300, used_percent: 42 } } } }))
  utimesSync(copied, 1_580_515_200, 1_580_515_200)
  // The older-mtime file holds the newer reading; the other file has the newest mtime and an older reading.
  utimesSync(join(sessions, 'rollout-test.jsonl'), 1_583_020_800, 1_583_020_800)
  const rows = await getCodexLimits(Math.floor(Date.now() / 1000), [{ agent: 'demo', sessionsDir: sessions }])
  expect(rows[0]).toMatchObject({ readAt: Date.parse('2020-06-01T00:00:00Z') / 1000, windows: [{ usedPercent: 42 }] })
})

it('returns login_changed when the login is replaced during the read, and never writes it back', async () => {
  const replaced = '{"tokens":"login-b-replaced-while-reading"}'
  fake(`printf '%s' '${replaced}' > "${auth()}"`)
  expect(await refreshCodexLimits()).toMatchObject([{ source: 'fallback', liveError: 'login_changed', stale: true }])
  expect(readFileSync(auth(), 'utf8')).toBe(replaced)
  expect(readdirSync(quotaRoot())).toEqual([])
})

it('re-reads a rollout replaced with the same size and a preserved mtime', async () => {
  const file = join(f.home, 'sessions', 'rollout-test.jsonl')
  const src = [{ agent: 'demo', sessionsDir: join(f.home, 'sessions') }]
  const rollout = (used: number) => JSON.stringify({
    timestamp: '2020-01-01T00:00:00Z', payload: { rate_limits: { primary: { window_minutes: 300, used_percent: used } } },
  })
  const now = Math.floor(Date.now() / 1000)
  // Pin the mtime to whole seconds first: utimes truncates sub-millisecond precision.
  utimesSync(file, 1_700_000_000, 1_700_000_000)
  const before = statSync(file)
  expect((await getCodexLimits(now, src))[0].windows[0].usedPercent).toBe(8)
  writeFileSync(file, rollout(9))
  utimesSync(file, 1_700_000_000, 1_700_000_000)
  expect(statSync(file).size).toBe(before.size)
  expect(statSync(file).mtimeMs).toBe(before.mtimeMs)
  expect((await getCodexLimits(now, src))[0].windows[0].usedPercent).toBe(9)
})

it('re-reads a rollout replaced by rename (new inode) with the same size and a preserved mtime', async () => {
  const sessions = join(f.home, 'sessions')
  const file = join(sessions, 'rollout-test.jsonl')
  const src = [{ agent: 'demo', sessionsDir: sessions }]
  const rollout = (used: number) => JSON.stringify({
    timestamp: '2020-01-01T00:00:00Z', payload: { rate_limits: { primary: { window_minutes: 300, used_percent: used } } },
  })
  const now = Math.floor(Date.now() / 1000)
  utimesSync(file, 1_700_000_000, 1_700_000_000)
  const before = statSync(file)
  expect((await getCodexLimits(now, src))[0].windows[0].usedPercent).toBe(8)
  // A new file under another name, then renamed over the old one: the inode changes.
  writeFileSync(`${file}.new`, rollout(9))
  utimesSync(`${file}.new`, 1_700_000_000, 1_700_000_000)
  renameSync(`${file}.new`, file)
  const after = statSync(file)
  expect(after.ino).not.toBe(before.ino)
  expect(after.size).toBe(before.size)
  expect(after.mtimeMs).toBe(before.mtimeMs)
  expect((await getCodexLimits(now, src))[0].windows[0].usedPercent).toBe(9)
})

// Pinned clock: the margin is compared to whole seconds, so the boundary is exact.
const NOW_SEC = 1_800_000_000
const freshLogin = (claims: object, lastRefresh = new Date(NOW_SEC * 1000).toISOString()) => loginFixture(claims, lastRefresh)
it.each([
  ['exactly 600 s before exp', NOW_SEC + 600, 'login_expiring'],
  ['601 s before exp', NOW_SEC + 601, 'live'],
])('expiry margin boundary: %s', async (_name, exp, outcome) => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW_SEC * 1000 })
  writeFileSync(auth(), freshLogin({ exp }))
  fake()
  const [row] = await refreshCodexLimits()
  if (outcome === 'live') expect(row).toMatchObject({ source: 'live' })
  else expect(row).toMatchObject({ source: 'fallback', liveError: 'login_expiring' })
})

it.each([
  ['no exp claim', freshLogin({})],
  ['unparsable last_refresh, far exp', freshLogin({ exp: NOW_SEC + 86400 }, 'not-a-date')],
  ['missing last_refresh, far exp', (() => { const o = JSON.parse(freshLogin({ exp: NOW_SEC + 86400 })); delete o.last_refresh; return JSON.stringify(o) })()],
])('keeps the current outcome when the expiry cannot be read: %s', async (_name, content) => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW_SEC * 1000 })
  writeFileSync(auth(), content)
  fake()
  expect(await refreshCodexLimits()).toMatchObject([{ source: 'live' }])
})

it.each([
  ['a real directory at 0500', 0o500, false],
  ['a directory at 0755', 0o755, false],
  ['a symlink in place', 0, true],
])('sweeps neither at start nor on the repeat when the root is %s', (_name, mode, link) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
  let victim: string
  if (link) {
    const elsewhere = join(f.root, 'elsewhere')
    mkdirSync(elsewhere)
    victim = join(elsewhere, 'q-old123')
    mkdirSync(victim)
    symlinkSync(elsewhere, quotaRoot())
  } else {
    makeRoot()
    victim = join(quotaRoot(), 'q-old123')
    mkdirSync(victim)
  }
  // Old enough to pass the age guard, so only the root check can keep it.
  utimesSync(victim, new Date(0), new Date(0))
  if (!link) chmodSync(quotaRoot(), mode)
  try {
    startCodexQuotaScratchSweep()
    expect(existsSync(victim)).toBe(true)
    vi.advanceTimersByTime(120_000)
    expect(existsSync(victim)).toBe(true)
  } finally {
    if (!link) chmodSync(quotaRoot(), 0o700)
  }
})

it('never sweeps when the temp directory cannot be resolved', () => {
  const root = makeRoot()
  const copy = join(root, 'q-old123')
  mkdirSync(copy); utimesSync(copy, new Date(0), new Date(0))
  sweepCodexQuotaScratch(null)
  expect(existsSync(copy)).toBe(true)
})

it('gives an RPC error text no way into the result, leaves the login and the scratch alone', async () => {
  fake('', '{"id":2,"error":{"message":"private diagnostic"}}')
  const rows = await refreshCodexLimits()
  expect(rows).toMatchObject([{ source: 'fallback', liveError: 'protocol', stale: true, readAt: 1577836800 }])
  expect(JSON.stringify(rows)).not.toContain('private diagnostic')
  expect(readFileSync(auth(), 'utf8')).toBe(AUTH)
  expect(readdirSync(quotaRoot())).toEqual([])
})

it.each([
  ['in place', (replaced: string) => `printf '%s' '${replaced}' > "${auth()}"`],
  ['by renaming a new inode over it', (replaced: string) => `printf '%s' '${replaced}' > "${auth()}.new" && mv "${auth()}.new" "${auth()}"`],
])('returns login_changed when auth.json is replaced %s during the read', async (_name, act) => {
  const replaced = '{"tokens":"login-b-replaced-while-reading"}'
  fake(act(replaced))
  expect(await refreshCodexLimits()).toMatchObject([{ source: 'fallback', liveError: 'login_changed', stale: true }])
  expect(readFileSync(auth(), 'utf8')).toBe(replaced)
  expect(readdirSync(quotaRoot())).toEqual([])
})

it('reads 1001 unchanged rollout files once, and shares one read between concurrent calls', async () => {
  const sessions = join(f.home, 'sessions')
  const many = join(sessions, 'many')
  mkdirSync(many)
  const line = JSON.stringify({ timestamp: '2020-01-01T00:00:00Z', payload: { rate_limits: { primary: { window_minutes: 300, used_percent: 3 } } } })
  for (let i = 0; i < 1001; i++) writeFileSync(join(many, `rollout-${i}.jsonl`), line + '\n')
  const src = [{ agent: 'demo', sessionsDir: sessions }]
  const now = Math.floor(Date.now() / 1000)
  const total = findRolloutFiles(sessions).length
  expect(total).toBe(1002)
  f.opens = 0
  await getCodexLimits(now, src)
  expect(f.opens).toBe(total)
  f.opens = 0
  await getCodexLimits(now, src)
  expect(f.opens).toBe(0)
  writeFileSync(join(many, 'rollout-new.jsonl'), line + '\n')
  f.opens = 0
  const [a, b] = await Promise.all([getCodexLimits(now, src), getCodexLimits(now, src)])
  expect(f.opens).toBe(1)
  expect(a).toEqual(b)
})

it('ignores a newer event with empty windows and keeps the last usable reading', async () => {
  const file = join(f.home, 'sessions', 'rollout-test.jsonl')
  appendFileSync(file, '\n' + JSON.stringify({ timestamp: '2020-02-01T00:00:00Z', payload: { rate_limits: { primary: {} } } }) + '\n')
  const [row] = await getCodexLimits(Math.floor(Date.now() / 1000), [{ agent: 'demo', sessionsDir: join(f.home, 'sessions') }])
  expect(row).toMatchObject({ readAt: 1577836800, windows: [{ usedPercent: 8, windowMinutes: 300 }] })
})

it('compares milliseconds, so two events in the same second pick the later one across files', async () => {
  const sessions = join(f.home, 'sessions')
  const ev = (ts: string, used: number) => JSON.stringify({ timestamp: ts, payload: { rate_limits: { primary: { window_minutes: 300, used_percent: used } } } }) + '\n'
  const a = join(sessions, 'rollout-a.jsonl')
  const b = join(sessions, 'rollout-b.jsonl')
  writeFileSync(a, ev('2020-01-01T00:00:00.200Z', 10))
  writeFileSync(b, ev('2020-01-01T00:00:00.900Z', 20))
  utimesSync(a, 1_583_020_800, 1_583_020_800) // newest mtime, earlier event
  utimesSync(b, 1_580_515_200, 1_580_515_200) // older mtime, later event
  utimesSync(join(sessions, 'rollout-test.jsonl'), 1_577_836_800, 1_577_836_800)
  const [row] = await getCodexLimits(Math.floor(Date.now() / 1000), [{ agent: 'demo', sessionsDir: sessions }])
  expect(row).toMatchObject({ readAt: 1577836800, windows: [{ usedPercent: 20 }] })
})

it('coalesces requests and bounds a stalled server', async () => {
  fake('sleep 15')
  const start = Date.now()
  const [a,b] = await Promise.all([refreshCodexLimits(400), refreshCodexLimits(400)])
  expect(Date.now()-start).toBeLessThan(4000)
  expect(a).toEqual(b)
  expect(a[0]).toMatchObject({ source: 'fallback', liveError: 'timeout' })
  expect(readFileSync(marker(),'utf8')).toBe('start\n')
  expect(readdirSync(quotaRoot())).toEqual([])
})

it('rejects home and workspace executables, symlink hops and linked authentication', async () => {
  fake()
  const good = f.bin
  for (const dir of [f.home, f.workspace]) {
    f.bin = join(dir, 'planted')
    fake()
    expect((await refreshCodexLimits())[0].source).toBe('fallback')
    f.override = join(f.root, 'via-' + (dir === f.home ? 'home' : 'workspace'))
    symlinkSync(f.bin, f.override)
    expect((await refreshCodexLimits())[0].source).toBe('fallback')
    f.override = ''
  }
  f.bin = good
  rmSync(auth())
  symlinkSync(join(f.home,'hooks.json'), auth())
  expect(await refreshCodexLimits()).toMatchObject([{ source: 'fallback', liveError: 'no_login' }])
  expect(existsSync(marker())).toBe(false)
})

it('refuses a shared inode even when the binary path looks safe', async () => {
  fake()
  linkSync(f.bin, join(f.workspace, 'alias'))
  expect((await refreshCodexLimits())[0].source).toBe('fallback')
  expect(existsSync(marker())).toBe(false)
})

it('uses the trusted per-agent override and preserves a valid reply on slow exit', async () => {
  fake()
  f.override = f.bin
  f.bin = join(f.root, 'missing')
  const script = readFileSync(f.override, 'utf8')
  writeFileSync(f.override, script + 'sleep 15\n')
  expect((await refreshCodexLimits(1200))[0].source).toBe('live')
  expect(readdirSync(quotaRoot())).toEqual([])
})

it('rejects malformed or out-of-range readings without inventing a measurement', async () => {
  fake('', '{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":101,"windowDurationMins":300}}}}')
  expect(await refreshCodexLimits()).toMatchObject([{ source: 'fallback', liveError: 'invalid', stale: true, readAt: 1577836800 }])
})

it('reads live even when hard links across filesystems fail (EXDEV)', async () => {
  fake()
  f.exdev = true
  try {
    expect(await refreshCodexLimits()).toMatchObject([{ source: 'live' }])
  } finally { f.exdev = false }
  expect(readdirSync(quotaRoot())).toEqual([])
})
