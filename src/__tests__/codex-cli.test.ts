// CODEXINSTALL1214: the Codex CLI the dashboard installs (src/web/codex-cli.ts) and its route.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import type http from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { initDatabase } from '../db.js'
import {
  codexCliStatus, installCodexCli, resolveCodexBin, codexBinForLaunch, ownCodexBin, pinnedCodexVersion,
  parseCodexVersion, compareVersions, resetCodexCliStateForTests, defaultCodexCliPaths,
  type CodexCliDeps, type CodexCliPaths,
} from '../web/codex-cli.js'

const ROOT = join(__dirname, '..', '..')

let base: string
let paths: CodexCliPaths
let pathDir: string
beforeEach(() => {
  resetCodexCliStateForTests()
  base = realpathSync(mkdtempSync(join(tmpdir(), 'codex-cli-')))
  paths = { pinDir: join(base, 'pin'), installDir: join(base, 'Install', '.codex-cli') }
  mkdirSync(paths.pinDir, { recursive: true })
  mkdirSync(join(base, 'Install'), { recursive: true })
  writeFileSync(join(paths.pinDir, 'package.json'), JSON.stringify({ private: true, dependencies: { '@openai/codex': '0.177.4' } }))
  writeFileSync(join(paths.pinDir, 'package-lock.json'), '{}')
  pathDir = join(base, 'bin')
  mkdirSync(pathDir)
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const exe = (file: string) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, '#!/bin/sh\n'); chmodSync(file, 0o755) }
// a fake npm ci: fills cwd with a codex that answers `version`
const fakeNpm = (version: string, rc: number | 'timeout' | 'missing' = 0) => async (cwd: string) => {
  if (rc === 0) { exe(join(cwd, 'node_modules', '.bin', 'codex')); writeFileSync(join(cwd, 'VERSION'), version) }
  return rc
}
// `codex --version` of a fake: the VERSION file next to node_modules, or the PATH/global fake's fixed answer
const fakeVersion = (globalAnswer = 'codex-cli 0.172.0') => async (bin: string) => {
  const v = join(bin, '..', '..', '..', 'VERSION')
  if (existsSync(v)) return `codex-cli ${readFileSync(v, 'utf-8')}`
  return globalAnswer
}
const deps = (over: Partial<CodexCliDeps> = {}): CodexCliDeps => ({
  env: { PATH: pathDir }, paths, version: fakeVersion(), npmCi: fakeNpm('0.177.4'), ...over,
})

describe('the pin in the repo', () => {
  it('scripts/codex-cli pins an exact version, and the lockfile holds an sha512 for the package and every platform', () => {
    const real = defaultCodexCliPaths()
    expect(real.pinDir).toBe(join(ROOT, 'scripts', 'codex-cli'))
    expect(real.installDir).toBe(join(ROOT, '.codex-cli'))
    const v = pinnedCodexVersion(real)
    expect(v).toMatch(/^\d+\.\d+\.\d+$/)
    const lock = JSON.parse(readFileSync(join(real.pinDir, 'package-lock.json'), 'utf-8')) as { packages: Record<string, { version?: string; integrity?: string }> }
    expect(lock.packages['node_modules/@openai/codex']).toMatchObject({ version: v })
    const pkgs = Object.entries(lock.packages).filter(([k]) => k.startsWith('node_modules/'))
    expect(pkgs.length).toBeGreaterThanOrEqual(5)
    for (const [k, p] of pkgs) {
      expect(p.integrity, k).toMatch(/^sha512-/)
      expect(String(p.version), k).toContain(v)
    }
    for (const plat of ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']) {
      expect(lock.packages[`node_modules/@openai/codex-${plat}`], plat).toBeDefined()
    }
  })

  it('the own install is ignored by git, with its swap folders', () => {
    const gi = readFileSync(join(ROOT, '.gitignore'), 'utf-8')
    for (const line of ['/.codex-cli/', '/.codex-cli.staging-*/', '/.codex-cli.old-*/']) expect(gi).toContain(line)
  })
})

describe('which codex a launch uses', () => {
  it('MARVEEN_CODEX_BIN first, then the own install, then codex on PATH', () => {
    exe(join(pathDir, 'codex'))
    expect(resolveCodexBin({ PATH: pathDir }, paths)).toEqual({ bin: join(pathDir, 'codex'), source: 'path' })
    expect(codexBinForLaunch({ PATH: pathDir }, paths)).toBe('codex')
    exe(ownCodexBin(paths))
    expect(resolveCodexBin({ PATH: pathDir }, paths)).toEqual({ bin: ownCodexBin(paths), source: 'own' })
    expect(codexBinForLaunch({ PATH: pathDir }, paths)).toBe(ownCodexBin(paths))
    const set = join(base, 'elsewhere', 'codex')
    exe(set)
    expect(resolveCodexBin({ PATH: pathDir, MARVEEN_CODEX_BIN: set }, paths)).toEqual({ bin: set, source: 'env' })
    expect(codexBinForLaunch({ PATH: pathDir, MARVEEN_CODEX_BIN: set }, paths)).toBe(set)
  })

  it('a MARVEEN_CODEX_BIN that names nothing is no codex (the own install does not stand in for it)', () => {
    exe(ownCodexBin(paths))
    expect(resolveCodexBin({ PATH: pathDir, MARVEEN_CODEX_BIN: join(base, 'none') }, paths)).toBeNull()
  })

  it('nothing found: null, and the launch keeps the plain name', () => {
    expect(resolveCodexBin({ PATH: pathDir }, paths)).toBeNull()
    expect(codexBinForLaunch({ PATH: pathDir }, paths)).toBe('codex')
  })

  it('the launch and the login use the resolver', () => {
    expect(readFileSync(join(ROOT, 'src', 'web', 'agent-process.ts'), 'utf-8')).toContain('MARVEEN_CODEX_BIN: codexBinForLaunch()')
    expect(readFileSync(join(ROOT, 'src', 'web', 'codex-login.ts'), 'utf-8')).toContain('codexBin: codexBinForLaunch()')
  })
})

describe('versions', () => {
  it('parses codex --version and compares numerically', () => {
    expect(parseCodexVersion('codex-cli 0.177.4\n')).toBe('0.177.4')
    expect(parseCodexVersion('nothing')).toBeNull()
    expect(compareVersions('0.172.0', '0.177.4')).toBe(-1)
    expect(compareVersions('0.177.4', '0.177.4')).toBe(0)
    expect(compareVersions('0.1000.0', '0.177.4')).toBe(1)
    expect(compareVersions('1.0.0', '0.999.9')).toBe(1)
  })
})

describe('status', () => {
  it('none found: an install is offered', async () => {
    expect(await codexCliStatus(deps())).toMatchObject({ found: false, source: null, version: null, pinned: '0.177.4', current: false, canInstall: true, installing: false })
  })
  it('an older global codex: found, not current', async () => {
    exe(join(pathDir, 'codex'))
    expect(await codexCliStatus(deps())).toMatchObject({ found: true, source: 'path', version: '0.172.0', current: false })
  })
  it('a newer global codex is current', async () => {
    exe(join(pathDir, 'codex'))
    expect(await codexCliStatus(deps({ version: fakeVersion('codex-cli 0.180.1') }))).toMatchObject({ found: true, version: '0.180.1', current: true })
  })
  it('a codex that does not answer --version is not found', async () => {
    exe(join(pathDir, 'codex'))
    expect(await codexCliStatus(deps({ version: async () => { throw new Error('x') } }))).toMatchObject({ found: false, source: 'path', current: false })
  })
  it('MARVEEN_CODEX_BIN set: no install from the dashboard', async () => {
    const set = join(base, 'elsewhere', 'codex')
    exe(set)
    expect(await codexCliStatus(deps({ env: { PATH: pathDir, MARVEEN_CODEX_BIN: set } }))).toMatchObject({ source: 'env', canInstall: false })
  })
})

describe('install', () => {
  it('installs the pin into .codex-cli and leaves no staging folder', async () => {
    const s = await installCodexCli(deps())
    expect(s).toMatchObject({ found: true, source: 'own', version: '0.177.4', current: true, lastError: null, installing: false })
    expect(existsSync(ownCodexBin(paths))).toBe(true)
    expect(readdirSync(join(base, 'Install'))).toEqual(['.codex-cli'])
  })

  it('npm ci gets the pinned package.json and lockfile and nothing else', async () => {
    let seen: string[] = []
    await installCodexCli(deps({ npmCi: async (cwd) => { seen = readdirSync(cwd).sort(); return fakeNpm('0.177.4')(cwd) } }))
    expect(seen).toEqual(['package-lock.json', 'package.json'])
  })

  it('an update replaces the earlier own install', async () => {
    mkdirSync(paths.installDir, { recursive: true })
    writeFileSync(join(paths.installDir, 'OLD'), 'x')
    const s = await installCodexCli(deps())
    expect(s.lastError).toBeNull()
    expect(existsSync(join(paths.installDir, 'OLD'))).toBe(false)
    expect(readdirSync(join(base, 'Install'))).toEqual(['.codex-cli'])
  })

  it.each([
    ['npm fails', fakeNpm('0.177.4', 1), 'npm_failed'],
    ['npm is missing', fakeNpm('0.177.4', 'missing'), 'npm_missing'],
    ['npm runs too long', fakeNpm('0.177.4', 'timeout'), 'timeout'],
    ['the installed codex reports another version', fakeNpm('0.176.0'), 'version_mismatch'],
  ] as const)('%s: the earlier install stays, no staging folder is left', async (_why, npmCi, error) => {
    mkdirSync(paths.installDir, { recursive: true })
    writeFileSync(join(paths.installDir, 'OLD'), 'x')
    const s = await installCodexCli(deps({ npmCi }))
    expect(s.lastError).toBe(error)
    expect(existsSync(join(paths.installDir, 'OLD'))).toBe(true)
    expect(readdirSync(join(base, 'Install'))).toEqual(['.codex-cli'])
  })

  it('a missing lockfile is refused before npm runs', async () => {
    rmSync(join(paths.pinDir, 'package-lock.json'))
    const npmCi = vi.fn(fakeNpm('0.177.4'))
    expect((await installCodexCli(deps({ npmCi }))).lastError).toBe('pin_missing')
    expect(npmCi).not.toHaveBeenCalled()
  })

  it('MARVEEN_CODEX_BIN set: refused, npm never runs', async () => {
    const npmCi = vi.fn(fakeNpm('0.177.4'))
    const s = await installCodexCli(deps({ env: { PATH: pathDir, MARVEEN_CODEX_BIN: '/x/codex' }, npmCi }))
    expect(s.lastError).toBe('env_override')
    expect(npmCi).not.toHaveBeenCalled()
    expect(existsSync(paths.installDir)).toBe(false)
  })

  it('one install at a time: a second call joins the running one', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const npmCi = vi.fn(async (cwd: string) => { await gate; return fakeNpm('0.177.4')(cwd) })
    const d = deps({ npmCi })
    const a = installCodexCli(d)
    const b = installCodexCli(d)
    expect((await codexCliStatus(d)).installing).toBe(true)
    release()
    const [sa, sb] = await Promise.all([a, b])
    expect(npmCi).toHaveBeenCalledTimes(1)
    expect(sa).toEqual(sb)
    expect(sa.installing).toBe(false)
  })
})

describe('route', () => {
  beforeAll(() => {
    process.env.NODE_ENV = 'test'
    initDatabase(':memory:')
  })
  const st = vi.hoisted(() => ({ calls: 0 }))
  vi.mock('../web/codex-cli.js', async (importOriginal) => {
    const orig = await importOriginal<typeof import('../web/codex-cli.js')>()
    const status = { found: true, source: 'own', path: '/x', version: '0.177.4', pinned: '0.177.4', current: true, canInstall: true, installing: false, lastError: null }
    return {
      ...orig,
      codexCliStatus: async (...a: unknown[]) => (a.length ? orig.codexCliStatus(...(a as [CodexCliDeps])) : status),
      installCodexCli: (...a: unknown[]) => { if (a.length) return orig.installCodexCli(...(a as [CodexCliDeps])); st.calls++; return Promise.resolve(status) },
    }
  })

  const run = async (path: string, method: string, auth: Record<string, unknown> | undefined) => {
    const { tryHandleCodexCli } = await import('../web/routes/codex-cli.js')
    let status = 0
    let body = ''
    const res = { writeHead: (s: number) => { status = s; return res }, setHeader: () => res, end: (b: string) => { body = b }, statusCode: 200, headersSent: false } as unknown as http.ServerResponse
    const req = { headers: {}, method, url: path } as unknown as http.IncomingMessage
    const handled = await tryHandleCodexCli({ req, res, path, method, url: new URL('http://127.0.0.1' + path), auth } as never)
    return { handled, status: status || (res as unknown as { statusCode: number }).statusCode, body: body ? JSON.parse(body) : null }
  }

  it('GET answers the status; another path is not handled', async () => {
    const r = await run('/api/codex-cli', 'GET', { kind: 'token' })
    expect(r.handled).toBe(true)
    expect(r.body).toMatchObject({ found: true, pinned: '0.177.4' })
    expect((await run('/api/codex-clix', 'GET', { kind: 'token' })).handled).toBe(false)
  })

  it('wrong methods are 405', async () => {
    expect((await run('/api/codex-cli', 'POST', { kind: 'session' })).status).toBe(405)
    expect((await run('/api/codex-cli/install', 'GET', { kind: 'session' })).status).toBe(405)
  })

  it('POST install is an owner action: the shared token is refused, an owner session installs', async () => {
    st.calls = 0
    const refused = await run('/api/codex-cli/install', 'POST', { kind: 'token' })
    expect(refused.status).toBe(403)
    expect(st.calls).toBe(0)
    const ok = await run('/api/codex-cli/install', 'POST', { kind: 'session', user: 'owner' })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ ok: true, current: true })
    expect(st.calls).toBe(1)
  })

  it('web.ts dispatches the route after the auth gate', () => {
    const src = readFileSync(join(ROOT, 'src', 'web.ts'), 'utf-8')
    const gate = src.indexOf('await gateRequest(req, res, url, path, method')
    const call = src.indexOf('await tryHandleCodexCli(routeCtx)')
    expect(gate).toBeGreaterThan(0)
    expect(call).toBeGreaterThan(gate)
  })
})
