// WORKERCREDPROMOTE: a worker's own OAuth refresh replaces its .credentials.json symlink with a private file (Claude Code
// writes with a rename). The relink in ensureWorkerCwd used to delete that file, and with it the only live pair (the
// refresh token is single-use). promoteWorkerCredentials moves a newer worker pair into the shared login first.
import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, statSync, readdirSync, lstatSync, readlinkSync, symlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { vi } from 'vitest'

// ensureWorkerCwd reads ~/.claude through os.homedir() and the fleet token through agent-process: both go to a
// temp home here, so the integration cases below never touch a real login.
const H = vi.hoisted(() => ({ home: '', fleet: false, security: [] as string[][], dirs: [] as string[] }))
vi.mock('node:os', async (orig) => {
  const o = await orig<typeof import('node:os')>()
  return { ...o, homedir: () => H.home || o.homedir() }
})
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-process.js')>()),
  hasFleetOauthToken: () => H.fleet,
}))
// ensureWorkerCwd ends with seedWorkerCredentials, which on macOS deletes the worker's Keychain item and reads the host's
// own login (`security find-generic-password`) into <configDir>/.credentials.json. Here no `security` call reaches the
// real binary (it is recorded and fails as "absent") and the host read returns null, so a Mac runs these cases like CI.
vi.mock('node:child_process', async (orig) => {
  const o = await orig<typeof import('node:child_process')>()
  const real = o.execFileSync as unknown as (file: string, args?: unknown, opts?: unknown) => unknown
  const execFileSync = (file: string, args?: unknown, opts?: unknown) => {
    if (file === '/usr/bin/security') {
      H.security.push(Array.isArray(args) ? args.map(String) : [])
      throw new Error('Keychain stubbed in this test')
    }
    return real(file, args, opts)
  }
  return { ...o, execFileSync: execFileSync as unknown as typeof o.execFileSync }
})
vi.mock('../web/claude-credentials.js', async (orig) => ({
  ...(await orig<typeof import('../web/claude-credentials.js')>()),
  readClaudeCodeOauthJson: () => null,
}))
const { promoteWorkerCredentials, ensureWorkerCwd, makeWorkerCtx } = await import('../web/agent-worker.js')

// Every temp dir of this file goes away after its case (they hold credential-shaped files).
afterEach(() => {
  for (const d of H.dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  H.home = ''
})

const pair = (refresh: string, expiresAt: number) => ({ accessToken: `acc-${refresh}`, refreshToken: refresh, expiresAt, scopes: ['user:inference'] })

function setup(worker: unknown, shared: unknown | undefined) {
  const d = mkdtempSync(join(tmpdir(), 'wcp-'))
  H.dirs.push(d)
  const w = join(d, 'worker.json')
  const s = join(d, 'shared.json')
  writeFileSync(w, typeof worker === 'string' ? worker : JSON.stringify(worker), { mode: 0o600 })
  if (shared !== undefined) writeFileSync(s, typeof shared === 'string' ? shared : JSON.stringify(shared), { mode: 0o600 })
  return { d, w, s }
}
const read = (p: string) => JSON.parse(readFileSync(p, 'utf-8'))

describe('promoteWorkerCredentials (WORKERCREDPROMOTE)', () => {
  it('promotes a newer worker pair over an emptied shared login', () => {
    const { w, s } = setup({ claudeAiOauth: pair('r2', 2000) }, { claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0 } })
    expect(promoteWorkerCredentials(w, s)).toBe('promoted')
    expect(read(s).claudeAiOauth.refreshToken).toBe('r2')
    expect(statSync(s).mode & 0o777).toBe(0o600)
  })

  it('promotes a newer worker pair over a spent but non-empty shared pair, keeping the other keys of the shared file', () => {
    const { w, s } = setup({ claudeAiOauth: pair('r2', 2000), mcpOAuth: { stale: true } },
      { claudeAiOauth: pair('r1', 1000), mcpOAuth: { live: true } })
    expect(promoteWorkerCredentials(w, s)).toBe('promoted')
    const out = read(s)
    expect(out.claudeAiOauth.refreshToken).toBe('r2')
    expect(out.mcpOAuth).toEqual({ live: true })
  })

  it('keeps the shared login when it is newer or the same pair', () => {
    const a = setup({ claudeAiOauth: pair('r1', 1000) }, { claudeAiOauth: pair('r2', 2000) })
    expect(promoteWorkerCredentials(a.w, a.s)).toBe('shared-kept')
    expect(read(a.s).claudeAiOauth.refreshToken).toBe('r2')
    const b = setup({ claudeAiOauth: pair('r1', 3000) }, { claudeAiOauth: pair('r1', 1000) })
    expect(promoteWorkerCredentials(b.w, b.s)).toBe('shared-kept')
    expect(read(b.s).claudeAiOauth.expiresAt).toBe(1000)
  })

  it('creates the shared login when it is missing', () => {
    const { w, s } = setup({ claudeAiOauth: pair('r2', 2000) }, undefined)
    expect(promoteWorkerCredentials(w, s)).toBe('promoted')
    expect(read(s).claudeAiOauth.refreshToken).toBe('r2')
  })

  it('skips an emptied or unreadable worker file and leaves the shared login untouched', () => {
    const shared = { claudeAiOauth: pair('r1', 1000) }
    const a = setup({ claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0 } }, shared)
    expect(promoteWorkerCredentials(a.w, a.s)).toBe('skipped')
    expect(read(a.s)).toEqual(shared)
    const b = setup('{not json', shared)
    expect(promoteWorkerCredentials(b.w, b.s)).toBe('skipped')
    expect(read(b.s)).toEqual(shared)
  })

  it('leaves no staging file behind', () => {
    const { d, w, s } = setup({ claudeAiOauth: pair('r2', 2000) }, { claudeAiOauth: pair('r1', 1000) })
    promoteWorkerCredentials(w, s)
    expect(readdirSync(d).sort()).toEqual(['shared.json', 'worker.json'])
    expect(existsSync(w)).toBe(true)
  })

  it('keeps the shared login on an equal expiresAt with a different refresh token (no evidence the worker pair is newer)', () => {
    const { w, s } = setup({ claudeAiOauth: pair('r2', 1000) }, { claudeAiOauth: pair('r1', 1000) })
    expect(promoteWorkerCredentials(w, s)).toBe('shared-kept')
    expect(read(s).claudeAiOauth.refreshToken).toBe('r1')
  })

  it('writes through a symlinked shared login and keeps the link', () => {
    const { d, w } = setup({ claudeAiOauth: pair('r2', 2000) }, undefined)
    const real = join(d, 'real.json')
    writeFileSync(real, JSON.stringify({ claudeAiOauth: pair('r1', 1000) }), { mode: 0o600 })
    const link = join(d, 'link.json')
    symlinkSync(real, link)
    expect(promoteWorkerCredentials(w, link)).toBe('promoted')
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(read(real).claudeAiOauth.refreshToken).toBe('r2')
  })

  it('a leftover staging file does not keep its old mode', () => {
    const { s, w } = setup({ claudeAiOauth: pair('r2', 2000) }, { claudeAiOauth: pair('r1', 1000) })
    writeFileSync(`${s}.tmp.${process.pid}.workerpromote`, 'stale', { mode: 0o644 })
    expect(promoteWorkerCredentials(w, s)).toBe('promoted')
    expect(statSync(s).mode & 0o777).toBe(0o600)
    expect(existsSync(`${s}.tmp.${process.pid}.workerpromote`)).toBe(false)
  })
})

// Each case runs as linux and as darwin (process.platform overridden), so CI also runs the macOS seed path.
describe.each(['linux', 'darwin'] as const)('ensureWorkerCwd relinks through promoteWorkerCredentials on %s (WORKERCREDPROMOTE)', (platform) => {
  const realPlatform = process.platform
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
    H.security.length = 0
  })
  afterEach(() => { Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true }) })
  // Never the host's own login: no Keychain read; on darwin the stub is on the path (the worker's delete hit it).
  function noHostKeychain() {
    expect(H.security.filter((a) => a[0] === 'find-generic-password')).toEqual([])
    if (platform === 'darwin') expect(H.security.length).toBeGreaterThan(0)
  }
  function home(fleet: boolean) {
    H.home = mkdtempSync(join(tmpdir(), 'wcp-home-'))
    H.dirs.push(H.home)
    H.fleet = fleet
    mkdirSync(join(H.home, '.claude'), { recursive: true })
    const shared = join(H.home, '.claude', '.credentials.json')
    writeFileSync(shared, JSON.stringify({ claudeAiOauth: pair('spent', 1000) }), { mode: 0o600 })
    const ctx = makeWorkerCtx('wcp-test-worker', join(H.home, '.wcp-worker'))
    mkdirSync(ctx.configDir, { recursive: true })
    const entry = join(ctx.configDir, '.credentials.json')
    writeFileSync(entry, JSON.stringify({ claudeAiOauth: pair('live', 2000) }), { mode: 0o600 })
    return { ctx, shared, entry }
  }

  it('without a fleet token: the newer worker pair reaches the shared login and the entry is a symlink again', () => {
    const { ctx, shared, entry } = home(false)
    ensureWorkerCwd(ctx)
    expect(read(shared).claudeAiOauth.refreshToken).toBe('live')
    expect(lstatSync(entry).isSymbolicLink()).toBe(true)
    expect(readlinkSync(entry)).toBe(shared)
    noHostKeychain()
  })

  it('with a fleet token: the shared login stays byte-identical', () => {
    const { ctx, shared } = home(true)
    const before = readFileSync(shared)
    ensureWorkerCwd(ctx)
    expect(readFileSync(shared).equals(before)).toBe(true)
    noHostKeychain()
  })
})

