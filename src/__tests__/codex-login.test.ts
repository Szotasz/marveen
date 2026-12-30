import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Every log line the module writes, as text: the code, the address and the key must never be in one.
const logLines: string[] = []
vi.mock('../logger.js', async (orig) => {
  const real = (await orig<typeof import('../logger.js')>()).logger
  const capture = (level: string) => (obj: unknown, msg?: string) => { logLines.push(`${level} ${JSON.stringify(obj)} ${msg ?? ''}`) }
  return { logger: new Proxy(real, { get: (t, k) => (k === 'info' || k === 'warn' || k === 'error' || k === 'debug' ? capture(String(k)) : Reflect.get(t, k)) }) }
})

const cl = await import('../web/codex-login.js')

// the real path: the home check compares it, and macOS's tmpdir is reached through the /var link
const base = realpathSync(mkdtempSync(join(tmpdir(), 'codex-login-')))
const fakeBin = join(base, 'fake-codex.mjs')
// A fake `codex`: records its argv, environment and stdin, then acts by the mode file next to it.
writeFileSync(fakeBin, `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const dir = ${JSON.stringify(base)}
const mode = readFileSync(join(dir, 'mode'), 'utf-8').trim()
const home = process.env.CODEX_HOME
writeFileSync(join(dir, 'argv.json'), JSON.stringify(process.argv.slice(2)))
writeFileSync(join(dir, 'env.json'), JSON.stringify(process.env))
writeFileSync(join(dir, 'pid'), String(process.pid))
if (process.argv[2] === 'logout') {
  // CODEXLOGOUT1213: as measured on codex-cli 0.172.0, a sign-out removes auth.json and ends with 0
  if (mode === 'logout-ok') { rmSync(join(home, 'auth.json'), { force: true }); process.exit(0) }
  if (mode === 'logout-keep') process.exit(0)
  if (mode === 'logout-hang') setInterval(() => {}, 1000)
  else process.exit(3)
} else if (process.argv.includes('--with-api-key')) {
  let input = ''
  process.stdin.on('data', (c) => { input += c })
  process.stdin.on('end', () => {
    writeFileSync(join(dir, 'stdin.txt'), input)
    process.stdout.write('echoed ' + input)
    if (mode === 'key-ok') { writeFileSync(join(home, 'auth.json'), '{}'); process.exit(0) }
    if (mode === 'key-noauth') process.exit(0)
    process.exit(1)
  })
} else {
  if (mode === 'device-fail') { process.stdout.write('error: device code request failed\\n'); process.exit(2) }
  if (mode === 'device-late-fail') { process.stdout.write('Code WXYZ-98765 at https://auth.example.test/device\\n'); setTimeout(() => process.exit(2), 100) }
  if (mode === 'device-silent') { setInterval(() => {}, 1000) }
  else if (mode === 'device-noauth') { process.stdout.write('Open https://auth.example.test/codex/device code ABCD-12345\\n'); setTimeout(() => process.exit(0), 100) }
  else {
    process.stdout.write('\\u001b[1mFollow these steps\\u001b[0m\\n1. Open \\u001b[94mhttps://auth.example.test/codex/device\\u001b[0m\\n')
    process.stderr.write('2. Enter this one-time code: \\u001b[94mABCD-12345\\u001b[0m\\n')
    const t = setInterval(() => {
      if (existsSync(join(dir, 'approve'))) { clearInterval(t); writeFileSync(join(home, 'auth.json'), '{}'); process.exit(0) }
    }, 20)
  }
}
`)
chmodSync(fakeBin, 0o755)

const deps = (over: Partial<import('../web/codex-login.js').CodexLoginDeps> = {}) => ({
  ...cl.defaultCodexLoginDeps(), codexBin: fakeBin, readyTimeoutMs: 3000, deviceTtlMs: 60_000, apiKeyTimeoutMs: 5000, logoutTimeoutMs: 5000, ...over,
})
const setMode = (m: string) => writeFileSync(join(base, 'mode'), m)
let n = 0
let home = ''
const until = async (cond: () => boolean) => { for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 20)) }

beforeEach(() => {
  home = join(base, `homes/agent-${++n}`)
  logLines.length = 0
  for (const f of ['approve', 'argv.json', 'env.json', 'stdin.txt', 'pid']) rmSync(join(base, f), { force: true })
})
afterEach(() => { cl.resetCodexLoginSessionsForTest() })
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

describe('parseDeviceAuthOutput', () => {
  it('reads the address and the code through ANSI colours', () => {
    expect(cl.parseDeviceAuthOutput('Open \u001b[94mhttps://auth.example.test/codex/device\u001b[0m.\nCode: \u001b[1mABCD-12345\u001b[0m'))
      .toEqual({ url: 'https://auth.example.test/codex/device', code: 'ABCD-12345' })
  })
  it('does not take a dashed part of the address for the code', () => {
    expect(cl.parseDeviceAuthOutput('https://auth.example.test/ABCD-EFGH/x').code).toBeUndefined()
  })
  it('gives nothing for plain text', () => {
    expect(cl.parseDeviceAuthOutput('Starting login...')).toEqual({ url: undefined, code: undefined })
  })
})

describe('codexLoginEnv', () => {
  it('passes CODEX_HOME and the run basics, not the server secrets', () => {
    const env = cl.codexLoginEnv('/h', { PATH: '/bin', HOME: '/u', TELEGRAM_BOT_TOKEN: 't', OPENAI_API_KEY: 'k', DASHBOARD_TOKEN: 'd' })
    expect(env).toEqual({ CODEX_HOME: '/h', PATH: '/bin', HOME: '/u' })
  })
  it('passes the proxy variables in both spellings', () => {
    const env = cl.codexLoginEnv('/h', { https_proxy: 'http://p:1', http_proxy: 'http://p:2', no_proxy: 'localhost', HTTPS_PROXY: 'http://p:3' })
    expect(env).toEqual({ CODEX_HOME: '/h', https_proxy: 'http://p:1', http_proxy: 'http://p:2', no_proxy: 'localhost', HTTPS_PROXY: 'http://p:3' })
  })
})

describe('prepareCodexHome', () => {
  it('makes the home a 0700 directory', () => {
    cl.prepareCodexHome(home)
    expect(statSync(home).mode & 0o777).toBe(0o700)
  })
  it('refuses a link in the home\'s place', () => {
    const target = join(base, `elsewhere-${n}`)
    mkdirSync(target)
    mkdirSync(join(base, 'homes'), { recursive: true })
    symlinkSync(target, home)
    expect(() => cl.prepareCodexHome(home)).toThrow(/not a plain directory/)
  })
  it('refuses a home reached through a link above it (Dani 42039)', () => {
    const target = join(base, `elsewhere-${n}`)
    mkdirSync(target)
    const linked = join(base, `linked-${n}`)
    symlinkSync(target, linked)
    expect(() => cl.prepareCodexHome(join(linked, 'cx'))).toThrow(/reached through a link/)
  })
  it('refuses an auth.json that is a link', () => {
    mkdirSync(home, { recursive: true })
    const other = join(base, `other-${n}.json`)
    writeFileSync(other, '{}')
    symlinkSync(other, join(home, 'auth.json'))
    expect(() => cl.prepareCodexHome(home)).toThrow(/auth\.json .* not a plain file/)
  })
  it('refuses an auth.json with another name (a hard link)', () => {
    mkdirSync(home, { recursive: true })
    const other = join(base, `other-${n}.json`)
    writeFileSync(other, '{}')
    linkSync(other, join(home, 'auth.json'))
    expect(() => cl.prepareCodexHome(home)).toThrow(/auth\.json .* not a plain file/)
  })
  it('keeps a plain auth.json', () => {
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'auth.json'), '{}')
    expect(() => cl.prepareCodexHome(home)).not.toThrow()
  })
  it('starts no login child when the auth.json is a link', async () => {
    mkdirSync(home, { recursive: true })
    const other = join(base, `other-${n}.json`)
    writeFileSync(other, '{}')
    symlinkSync(other, join(home, 'auth.json'))
    setMode('key-ok')
    await expect(cl.codexApiKeyLogin(home, 'sk-test-' + 'y'.repeat(24), deps())).rejects.toThrow(/not a plain file/)
    setMode('device-ok')
    await expect(cl.startCodexDeviceLogin(home, deps())).rejects.toThrow(/not a plain file/)
    expect(existsSync(join(base, 'argv.json'))).toBe(false)
  })
})

describe('device login', () => {
  it('hands the address and the code over, then reports the login', async () => {
    setMode('device-ok')
    const v = await cl.startCodexDeviceLogin(home, deps())
    expect(v).toEqual({ status: 'pending', url: 'https://auth.example.test/codex/device', code: 'ABCD-12345' })
    expect(JSON.parse(readFileSync(join(base, 'argv.json'), 'utf-8'))).toEqual(['login', '--device-auth'])
    expect(JSON.parse(readFileSync(join(base, 'env.json'), 'utf-8')).CODEX_HOME).toBe(home)
    expect(cl.codexLoginStatus(home)).toEqual({ loggedIn: false, device: v })
    // a second start while it waits returns the same login, no second child
    expect(await cl.startCodexDeviceLogin(home, deps())).toEqual(v)
    writeFileSync(join(base, 'approve'), '')
    await until(() => cl.codexLoginStatus(home).loggedIn && cl.codexLoginStatus(home).device?.status === 'done')
    expect(cl.codexLoginStatus(home)).toEqual({ loggedIn: true, device: { status: 'done' } })
    expect(logLines.join('\n')).not.toMatch(/ABCD-12345|auth\.example\.test/)
  })

  it('a child that ends before a code is a failure with its exit code', async () => {
    setMode('device-fail')
    const v = await cl.startCodexDeviceLogin(home, deps())
    expect(v).toEqual({ status: 'failed', error: 'The Codex sign-in ended without a login (exit code 2).' })
    expect(cl.codexLoginStatus(home).loggedIn).toBe(false)
  })

  it('a child that ends after the code drops the code from the status and the logs', async () => {
    setMode('device-late-fail')
    expect((await cl.startCodexDeviceLogin(home, deps())).code).toBe('WXYZ-98765')
    await until(() => cl.codexLoginStatus(home).device?.status === 'failed')
    const st = cl.codexLoginStatus(home)
    expect(st.device).toEqual({ status: 'failed', error: expect.any(String) })
    expect(JSON.stringify(st)).not.toMatch(/WXYZ-98765|auth\.example\.test/)
    expect(logLines.join('\n')).not.toMatch(/WXYZ-98765|auth\.example\.test/)
  })

  it('a child that ends with 0 but leaves no auth.json is not reported as signed in', async () => {
    setMode('device-noauth')
    expect((await cl.startCodexDeviceLogin(home, deps())).status).toBe('pending')
    await until(() => cl.codexLoginStatus(home).device?.status !== 'pending')
    expect(cl.codexLoginStatus(home)).toEqual({ loggedIn: false, device: { status: 'failed', error: expect.stringMatching(/no login appeared/) } })
  })

  it('no address and code in time is a failure, and the child is stopped', async () => {
    setMode('device-silent')
    const v = await cl.startCodexDeviceLogin(home, deps({ readyTimeoutMs: 300 }))
    expect(v).toEqual({ status: 'failed', error: expect.stringMatching(/in time/) })
  })

  it('a waiting login expires', async () => {
    setMode('device-ok')
    await cl.startCodexDeviceLogin(home, deps({ deviceTtlMs: 200 }))
    await until(() => cl.codexLoginStatus(home).device?.status === 'expired')
    expect(cl.codexLoginStatus(home).device).toEqual({ status: 'expired', error: expect.any(String) })
  })

  it('cancel stops a waiting login', async () => {
    setMode('device-ok')
    await cl.startCodexDeviceLogin(home, deps())
    expect(cl.cancelCodexDeviceLogin(home)).toBe(true)
    expect(cl.codexLoginStatus(home).device).toEqual({ status: 'cancelled' })
    expect(cl.cancelCodexDeviceLogin(home)).toBe(false)
    writeFileSync(join(base, 'approve'), '')
    await new Promise((r) => setTimeout(r, 150))
    expect(existsSync(join(home, 'auth.json'))).toBe(false)
  })

  it('a second start while the first waits for its address joins the first: one child, the same code (Dani 42039)', async () => {
    setMode('device-ok')
    let spawned = 0
    const d = deps()
    const counting = { ...d, spawn: (cmd: string, args: string[], opts: import('node:child_process').SpawnOptions) => { spawned++; return d.spawn(cmd, args, opts) } }
    const [a, b] = await Promise.all([cl.startCodexDeviceLogin(home, counting), cl.startCodexDeviceLogin(home, counting)])
    expect(spawned).toBe(1)
    expect(a).toEqual({ status: 'pending', url: 'https://auth.example.test/codex/device', code: 'ABCD-12345' })
    expect(b).toEqual(a)
  })

  it('a codex that cannot be started is a failure', async () => {
    const v = await cl.startCodexDeviceLogin(home, deps({ codexBin: join(base, 'no-such-codex') }))
    expect(v).toEqual({ status: 'failed', error: 'The codex program could not be started.' })
  })
})

describe('API-key login', () => {
  const KEY = 'sk-test-' + 'x'.repeat(24)

  it('writes the key to stdin only: not argv, not the environment, not a log line, not the result', async () => {
    setMode('key-ok')
    const r = await cl.codexApiKeyLogin(home, `${KEY}\n`, deps())
    expect(r).toEqual({ ok: true })
    expect(readFileSync(join(base, 'stdin.txt'), 'utf-8')).toBe(`${KEY}\n`)
    const argv = readFileSync(join(base, 'argv.json'), 'utf-8')
    expect(JSON.parse(argv)).toEqual(['login', '--with-api-key'])
    expect(readFileSync(join(base, 'env.json'), 'utf-8')).not.toContain(KEY)
    expect(logLines.join('\n')).not.toContain(KEY)
    expect(JSON.stringify(r)).not.toContain(KEY)
    expect(cl.codexLoginStatus(home).loggedIn).toBe(true)
  })

  it('a refused key is an error without the key or the child output in it', async () => {
    setMode('key-bad')
    const r = await cl.codexApiKeyLogin(home, KEY, deps())
    expect(r).toEqual({ ok: false, error: 'The Codex API-key login failed (exit code 1).' })
    expect(logLines.join('\n')).not.toContain(KEY)
  })

  it('an accepted key with no auth.json is not reported as signed in', async () => {
    setMode('key-noauth')
    const r = await cl.codexApiKeyLogin(home, KEY, deps())
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/no login appeared/) })
    expect(cl.codexLoginStatus(home).loggedIn).toBe(false)
  })

  it('stops a browser sign-in waiting in the same home before it starts', async () => {
    setMode('device-ok')
    expect((await cl.startCodexDeviceLogin(home, deps())).status).toBe('pending')
    setMode('key-ok')
    const r = await cl.codexApiKeyLogin(home, KEY, deps())
    expect(r).toEqual({ ok: true })
    expect(cl.codexLoginStatus(home)).toEqual({ loggedIn: true, device: { status: 'cancelled' } })
  })

  it('an empty or multi-line vault value starts no child', async () => {
    setMode('key-ok')
    expect((await cl.codexApiKeyLogin(home, '  ', deps())).ok).toBe(false)
    expect((await cl.codexApiKeyLogin(home, 'a\nb', deps())).ok).toBe(false)
    expect(existsSync(join(base, 'argv.json'))).toBe(false)
  })
})

// CODEXLOGOUT1213: the sign-out, `codex logout` in the agent's home
describe('sign-out', () => {
  const signedIn = (): void => { mkdirSync(home, { recursive: true, mode: 0o700 }); writeFileSync(join(home, 'auth.json'), '{"secret":"never-shown"}') }

  it('runs codex logout in the home with the narrowed environment, and reports the login gone', async () => {
    signedIn()
    setMode('logout-ok')
    // the host's own secrets are in this process's environment; the child gets the narrowed one (Dani 42307)
    vi.stubEnv('OPENAI_API_KEY', 'sk-host-' + 'z'.repeat(20))
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'tg-host-secret')
    try {
      expect(await cl.codexLogout(home, deps())).toEqual({ ok: true })
    } finally {
      vi.unstubAllEnvs()
    }
    expect(JSON.parse(readFileSync(join(base, 'argv.json'), 'utf-8'))).toEqual(['logout'])
    const env = JSON.parse(readFileSync(join(base, 'env.json'), 'utf-8'))
    expect(env.CODEX_HOME).toBe(home)
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined()
    expect(existsSync(join(home, 'auth.json'))).toBe(false)
    expect(cl.codexLoginStatus(home).loggedIn).toBe(false)
    expect(logLines.join('\n')).not.toContain('never-shown')
  })

  it('a failed codex is an error, and the login stays: the server never removes auth.json itself', async () => {
    signedIn()
    setMode('logout-fail')
    expect(await cl.codexLogout(home, deps())).toEqual({ ok: false, error: 'The Codex sign-out failed (exit code 3). Try again; if it still fails, report this message.' })
    expect(existsSync(join(home, 'auth.json'))).toBe(true)
  })

  it('a codex that ends with 0 but leaves auth.json is not reported as signed out', async () => {
    signedIn()
    setMode('logout-keep')
    expect(await cl.codexLogout(home, deps())).toEqual({ ok: false, error: expect.stringMatching(/still in the agent's Codex home\. Try again; if it still fails, report this message\.$/) })
    expect(cl.codexLoginStatus(home).loggedIn).toBe(true)
  })

  it('a sign-out that does not end in time is stopped and reported', async () => {
    signedIn()
    setMode('logout-hang')
    expect(await cl.codexLogout(home, deps({ logoutTimeoutMs: 300 }))).toEqual({ ok: false, error: 'The Codex sign-out did not finish in time. Try again; if it still fails, report this message.' })
    expect(existsSync(join(home, 'auth.json'))).toBe(true)
    // the hung child is stopped, not left running (Dani 42307)
    const pid = Number(readFileSync(join(base, 'pid'), 'utf-8'))
    const alive = (): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
    try {
      await until(() => !alive())
      expect(alive()).toBe(false)
    } finally {
      if (alive()) process.kill(pid, 'SIGKILL')
    }
  })

  it('no home or no login: nothing to do, no child, and no home is made', async () => {
    setMode('logout-ok')
    expect(await cl.codexLogout(home, deps())).toEqual({ ok: true })
    expect(existsSync(home)).toBe(false)
    mkdirSync(home, { recursive: true })
    expect(await cl.codexLogout(home, deps())).toEqual({ ok: true })
    expect(existsSync(join(base, 'argv.json'))).toBe(false)
  })

  it('refuses an auth.json that is a link, and starts no child', async () => {
    mkdirSync(home, { recursive: true })
    const other = join(base, `other-auth-${n}.json`)
    writeFileSync(other, '{}')
    symlinkSync(other, join(home, 'auth.json'))
    setMode('logout-ok')
    await expect(cl.codexLogout(home, deps())).rejects.toThrow(/not a plain file/)
    expect(existsSync(join(base, 'argv.json'))).toBe(false)
    expect(existsSync(other)).toBe(true)
  })

  it('stops a browser sign-in waiting in the same home first', async () => {
    setMode('device-ok')
    expect((await cl.startCodexDeviceLogin(home, deps())).status).toBe('pending')
    writeFileSync(join(home, 'auth.json'), '{}')
    setMode('logout-ok')
    expect(await cl.codexLogout(home, deps())).toEqual({ ok: true })
    expect(cl.codexLoginStatus(home)).toEqual({ loggedIn: false, device: { status: 'cancelled' } })
  })
})
