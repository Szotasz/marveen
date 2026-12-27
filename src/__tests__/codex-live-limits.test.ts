import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'

const f = vi.hoisted(() => ({ root: '', home: '', bin: '', scratch: '', workspace: '', override: '', exdev: false }))
// Restricted runners cannot stat every ancestor of the checkout. Model those
// ancestors as plain directories; real files, links and child processes below.
vi.mock('node:fs', async orig => {
  const fs = await orig<typeof import('node:fs')>()
  const virtual = (path: string) => f.root && (path === f.root || path.startsWith(f.root + sep) || f.root.startsWith(path + sep))
  const native = (path: string) => virtual(path) ? resolve(path) : fs.realpathSync.native(path)
  // A hard link across filesystems (e.g. Linux tmpfs /tmp) fails with EXDEV; the read must not depend on one.
  const linkSync = (a: string, b: string) => { if (f.exdev) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); return fs.linkSync(a, b) }
  return { ...fs, linkSync, realpathSync: Object.assign((p: string) => fs.realpathSync(p), { native }),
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
const { refreshCodexLimits } = await import('../web/codex-live-limits.js')
const { tryHandleTokenUsage } = await import('../web/routes/token-usage.js')

const auth = () => join(f.home, 'auth.json')
const AUTH = '{"tokens":"fixture"}'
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
  writeFileSync(auth(), AUTH)
  writeFileSync(join(f.home,'sessions','rollout-test.jsonl'), JSON.stringify({
    timestamp: '2020-01-01T00:00:00Z', payload: { rate_limits: { primary: { window_minutes: 300, used_percent: 8 } } },
  }))
  vi.stubEnv('OPENAI_API_KEY', 'fixture')
  vi.stubEnv('OPENAI_BASE_URL', 'fixture')
})
afterEach(() => {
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
  expect(readdirSync(f.scratch)).toEqual([])
})

it.each(['printf \'{"tokens":"updated"}\' > auth.json', 'printf \'{"tokens":"updated"}\' > next && mv next auth.json'])('preserves refresh even on RPC failure: %s', async action => {
  fake(action, '{"id":2,"error":{"message":"private diagnostic"}}')
  const rows = await refreshCodexLimits()
  expect(rows).toMatchObject([{ source: 'fallback', liveError: 'protocol', stale: true, readAt: 1577836800 }])
  expect(JSON.stringify(rows)).not.toContain('private diagnostic')
  expect(readFileSync(auth(),'utf8')).toBe('{"tokens":"updated"}')
  expect(lstatSync(auth()).nlink).toBe(1)
  expect(readdirSync(f.scratch)).toEqual([])
})

it('does not replace a concurrent new login', async () => {
  fake(`printf '{"tokens":"changed"}' > newer && mv newer "${auth()}" && printf '{"tokens":"rotated"}' > next && mv next auth.json`)
  expect(await refreshCodexLimits()).toMatchObject([{ source: 'fallback', liveError: 'login_changed' }])
  expect(readFileSync(auth(),'utf8')).toBe('{"tokens":"changed"}')
})

it('coalesces requests and bounds a stalled server', async () => {
  fake('sleep 15')
  const start = Date.now()
  const [a,b] = await Promise.all([refreshCodexLimits(400), refreshCodexLimits(400)])
  expect(Date.now()-start).toBeLessThan(4000)
  expect(a).toEqual(b)
  expect(a[0]).toMatchObject({ source: 'fallback', liveError: 'timeout' })
  expect(readFileSync(marker(),'utf8')).toBe('start\n')
  expect(readdirSync(f.scratch)).toEqual([])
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
  expect(readdirSync(f.scratch)).toEqual([])
})

it('rejects malformed or out-of-range readings without inventing a measurement', async () => {
  fake('', '{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":101,"windowDurationMins":300}}}}')
  expect(await refreshCodexLimits()).toMatchObject([{ source: 'fallback', liveError: 'invalid', stale: true, readAt: 1577836800 }])
})

it('reads live and publishes even when hard links across filesystems fail (EXDEV)', async () => {
  fake()
  f.exdev = true
  try {
    expect(await refreshCodexLimits()).toMatchObject([{ source: 'live' }])
  } finally { f.exdev = false }
  expect(readdirSync(f.scratch)).toEqual([])
})

it('a truncated copy written by the CLI never reaches the agent login', async () => {
  fake("printf '{\"tok' > auth.json")
  expect(await refreshCodexLimits()).toMatchObject([{ source: 'fallback', liveError: 'invalid' }])
  expect(readFileSync(auth(), 'utf8')).toBe(AUTH)
  expect(readdirSync(f.home).filter(n => n.endsWith('.tmp'))).toEqual([])
  expect(readdirSync(f.scratch)).toEqual([])
})
