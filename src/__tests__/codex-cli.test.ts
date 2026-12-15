// CODEXINSTALL1214: the Codex CLI the dashboard installs (src/web/codex-cli.ts) and its route.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import type http from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync, readdirSync, realpathSync, symlinkSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { initDatabase, createDashboardUser, getDb } from '../db.js'
import {
  codexCliStatus, installCodexCli, resolveCodexBin, codexBinForLaunch, ownCodexBin, pinnedCodexVersion,
  parseCodexVersion, compareVersions, resetCodexCliStateForTests, defaultCodexCliPaths, classifyNpmFailure, NPM_CI_ARGS,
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
type NpmCode = number | 'timeout' | 'missing'
// a fake npm ci: fills cwd with a codex that answers `version`
const fakeNpm = (version: string, code: NpmCode = 0, stderr = '') => async (cwd: string) => {
  if (code === 0) { exe(join(cwd, 'node_modules', '.bin', 'codex')); writeFileSync(join(cwd, 'VERSION'), version) }
  return { code, stderr }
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
const install = async (d: CodexCliDeps) => {
  const p = installCodexCli(d)
  expect(p).not.toBeNull()
  return p!
}

describe('the pin in the repo', () => {
  it('scripts/codex-cli pins an exact version; the lock: sha512 and registry.npmjs.org for every package, all six platforms', () => {
    const real = defaultCodexCliPaths()
    expect(real.pinDir).toBe(join(ROOT, 'scripts', 'codex-cli'))
    expect(real.installDir).toBe(join(ROOT, '.codex-cli'))
    const v = pinnedCodexVersion(real)
    expect(v).toMatch(/^\d+\.\d+\.\d+$/)
    const lock = JSON.parse(readFileSync(join(real.pinDir, 'package-lock.json'), 'utf-8')) as { packages: Record<string, { version?: string; integrity?: string; resolved?: string }> }
    expect(lock.packages['']).toMatchObject({ dependencies: { '@openai/codex': v } })
    expect(lock.packages['node_modules/@openai/codex']?.version).toBe(v)
    const pkgs = Object.entries(lock.packages).filter(([k]) => k.startsWith('node_modules/'))
    for (const [k, p] of pkgs) {
      expect(p.integrity, k).toMatch(/^sha512-[A-Za-z0-9+/]+=*$/)
      expect(p.resolved, k).toMatch(/^https:\/\/registry\.npmjs\.org\//)
    }
    const plats = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']
    for (const plat of plats) expect(lock.packages[`node_modules/@openai/codex-${plat}`]?.version, plat).toBe(`${v}-${plat}`)
    expect(pkgs.map(([k]) => k).sort()).toEqual(['node_modules/@openai/codex', ...plats.map((p) => `node_modules/@openai/codex-${p}`)].sort())
  })

  it('the own install is ignored by git, with its swap folders', () => {
    const gi = readFileSync(join(ROOT, '.gitignore'), 'utf-8')
    for (const line of ['/.codex-cli/', '/.codex-cli.tmp-*/', '/.codex-cli.old-*/']) expect(gi).toContain(line)
  })

  it('npm ci runs without scripts, with the optional (platform) packages, from the lock', () => {
    expect([...NPM_CI_ARGS]).toEqual(['ci', '--ignore-scripts', '--include=optional', '--no-audit', '--no-fund', '--loglevel=error'])
  })
})

describe('which codex a launch uses', () => {
  it('MARVEEN_CODEX_BIN first, then the own install, then codex on PATH; the launch gets the resolved path', () => {
    exe(join(pathDir, 'codex'))
    expect(resolveCodexBin({ PATH: pathDir }, paths)).toEqual({ bin: join(pathDir, 'codex'), source: 'path' })
    expect(codexBinForLaunch({ PATH: pathDir }, paths)).toBe(join(pathDir, 'codex'))
    exe(ownCodexBin(paths))
    expect(resolveCodexBin({ PATH: pathDir }, paths)).toEqual({ bin: ownCodexBin(paths), source: 'own' })
    expect(codexBinForLaunch({ PATH: pathDir }, paths)).toBe(ownCodexBin(paths))
    const set = join(base, 'elsewhere', 'codex')
    exe(set)
    expect(resolveCodexBin({ PATH: pathDir, MARVEEN_CODEX_BIN: set }, paths)).toEqual({ bin: set, source: 'env' })
    expect(codexBinForLaunch({ PATH: pathDir, MARVEEN_CODEX_BIN: set }, paths)).toBe(set)
    // a bare name in MARVEEN_CODEX_BIN is resolved on PATH, and the launch gets the path
    expect(codexBinForLaunch({ PATH: pathDir, MARVEEN_CODEX_BIN: 'codex' }, paths)).toBe(join(pathDir, 'codex'))
  })

  it('a MARVEEN_CODEX_BIN that names nothing is no codex (the own install does not stand in for it); the launch keeps it', () => {
    exe(ownCodexBin(paths))
    const none = join(base, 'none')
    expect(resolveCodexBin({ PATH: pathDir, MARVEEN_CODEX_BIN: none }, paths)).toBeNull()
    expect(codexBinForLaunch({ PATH: pathDir, MARVEEN_CODEX_BIN: none }, paths)).toBe(none)
  })

  it('nothing found: null, and the launch keeps the plain name', () => {
    expect(resolveCodexBin({ PATH: pathDir }, paths)).toBeNull()
    expect(codexBinForLaunch({ PATH: pathDir }, paths)).toBe('codex')
  })

  it('D1: a link in place of .codex-cli is not followed (PATH wins)', () => {
    const target = join(base, 'planted')
    exe(join(target, 'node_modules', '.bin', 'codex'))
    symlinkSync(target, paths.installDir)
    exe(join(pathDir, 'codex'))
    expect(resolveCodexBin({ PATH: pathDir }, paths)).toEqual({ bin: join(pathDir, 'codex'), source: 'path' })
  })

  it('D1: a codex whose realpath leaves .codex-cli is not the own install', () => {
    const outside = join(base, 'outside', 'codex')
    exe(outside)
    mkdirSync(join(paths.installDir, 'node_modules', '.bin'), { recursive: true })
    symlinkSync(outside, ownCodexBin(paths))
    expect(resolveCodexBin({ PATH: pathDir }, paths)).toBeNull()
  })

  it('D1: the npm layout (.bin/codex -> ../@openai/codex/bin/codex.js) stays inside, so it is the own install', () => {
    const js = join(paths.installDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    exe(js)
    mkdirSync(join(paths.installDir, 'node_modules', '.bin'), { recursive: true })
    symlinkSync('../@openai/codex/bin/codex.js', ownCodexBin(paths))
    expect(resolveCodexBin({ PATH: pathDir }, paths)).toEqual({ bin: ownCodexBin(paths), source: 'own' })
  })

  it('the launch and the login use the resolver', () => {
    expect(readFileSync(join(ROOT, 'src', 'web', 'agent-process.ts'), 'utf-8')).toContain('MARVEEN_CODEX_BIN: engineConfig.codexBinary ?? codexBinForLaunch()')
    expect(readFileSync(join(ROOT, 'src', 'web', 'codex-login.ts'), 'utf-8')).toContain('codexBin: codexBinForLaunch()')
  })
})

describe('versions', () => {
  it('parses codex --version strictly and compares numerically', () => {
    expect(parseCodexVersion('codex-cli 0.177.4\n')).toBe('0.177.4')
    expect(parseCodexVersion('nothing')).toBeNull()
    expect(parseCodexVersion('codex-cli 0.178.0-alpha.2')).toBeNull()
    expect(parseCodexVersion('0.177.4')).toBeNull()
    expect(parseCodexVersion('something 1.2.3 codex-cli 0.177.4')).toBeNull()
    expect(compareVersions('0.172.0', '0.177.4')).toBe(-1)
    expect(compareVersions('0.177.4', '0.177.4')).toBe(0)
    expect(compareVersions('0.99.0', '0.177.4')).toBe(-1)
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
  it('a newer global codex is current (numerically)', async () => {
    exe(join(pathDir, 'codex'))
    expect(await codexCliStatus(deps({ version: fakeVersion('codex-cli 0.1000.1') }))).toMatchObject({ found: true, version: '0.1000.1', current: true })
  })
  it.each([
    ['does not answer --version', async (): Promise<string> => { throw new Error('x') }],
    ['is a pre-release', async (): Promise<string> => 'codex-cli 0.200.0-alpha.1'],
    ['prints something else', async (): Promise<string> => 'hello'],
  ] as const)('a codex that %s: found, version unknown, not current', async (_why, version) => {
    exe(join(pathDir, 'codex'))
    expect(await codexCliStatus(deps({ version }))).toMatchObject({ found: true, source: 'path', version: null, current: false })
  })
  it('the status measures the binary the launch gets', async () => {
    exe(join(pathDir, 'codex'))
    exe(ownCodexBin(paths))
    const seen: string[] = []
    const s = await codexCliStatus(deps({ version: async (bin) => { seen.push(bin); return 'codex-cli 0.177.4' } }))
    expect(seen).toEqual([codexBinForLaunch({ PATH: pathDir }, paths)])
    expect(s.path).toBe(seen[0])
  })
  it('MARVEEN_CODEX_BIN set: no install from the dashboard', async () => {
    const set = join(base, 'elsewhere', 'codex')
    exe(set)
    expect(await codexCliStatus(deps({ env: { PATH: pathDir, MARVEEN_CODEX_BIN: set } }))).toMatchObject({ source: 'env', canInstall: false })
  })
  // CODEXINSTFOLLOW1214 (3): a missing pin is a status, not a thrown error (the route answered 500 before)
  it.each([
    ['is missing', () => rmSync(join(paths.pinDir, 'package.json'))],
    ['pins no exact version', () => writeFileSync(join(paths.pinDir, 'package.json'), JSON.stringify({ dependencies: { '@openai/codex': '^0.177.4' } }))],
  ] as const)('scripts/codex-cli/package.json %s: pinned null, not current', async (_why, breakPin) => {
    exe(join(pathDir, 'codex'))
    breakPin()
    expect(await codexCliStatus(deps({ version: fakeVersion('codex-cli 0.1000.1') }))).toMatchObject({ found: true, version: '0.1000.1', pinned: null, current: false })
  })
})

describe('install', () => {
  it('installs the pin into .codex-cli and leaves no temporary folder', async () => {
    const s = await install(deps())
    expect(s).toMatchObject({ found: true, source: 'own', version: '0.177.4', current: true, lastError: null, installing: false })
    expect(existsSync(ownCodexBin(paths))).toBe(true)
    expect(readdirSync(join(base, 'Install'))).toEqual(['.codex-cli'])
  })

  it('npm ci runs in a .codex-cli.tmp-* folder of the same parent, with the pinned package.json and lockfile only', async () => {
    let seen: string[] = []
    let cwdSeen = ''
    await install(deps({ npmCi: async (cwd) => { cwdSeen = cwd; seen = readdirSync(cwd).sort(); return fakeNpm('0.177.4')(cwd) } }))
    expect(seen).toEqual(['package-lock.json', 'package.json'])
    expect(cwdSeen.startsWith(`${paths.installDir}.tmp-`)).toBe(true)
  })

  it('an update replaces the earlier own install', async () => {
    mkdirSync(paths.installDir, { recursive: true })
    writeFileSync(join(paths.installDir, 'OLD'), 'x')
    const s = await install(deps())
    expect(s.lastError).toBeNull()
    expect(existsSync(join(paths.installDir, 'OLD'))).toBe(false)
    expect(readdirSync(join(base, 'Install'))).toEqual(['.codex-cli'])
  })

  it.each([
    ['npm fails without a known code', fakeNpm('0.177.4', 1, 'npm error something odd'), 'npm_failed'],
    ['the network is down', fakeNpm('0.177.4', 1, 'npm error code ENOTFOUND\nnpm error network request failed'), 'network'],
    ['the tarball does not match the lock', fakeNpm('0.177.4', 1, 'npm error code EINTEGRITY\nnpm error sha512-... integrity checksum failed'), 'integrity'],
    ['the disk is full', fakeNpm('0.177.4', 1, 'npm error code ENOSPC'), 'no_space'],
    ['npm is missing', fakeNpm('0.177.4', 'missing'), 'npm_missing'],
    ['npm runs too long', fakeNpm('0.177.4', 'timeout'), 'timeout'],
    ['the installed codex reports another version', fakeNpm('0.176.0'), 'version_mismatch'],
    ['the installed codex reports a newer version (exact match only)', fakeNpm('0.177.5'), 'version_mismatch'],
  ] as const)('%s: the earlier install stays, no temporary folder is left', async (_why, npmCi, error) => {
    mkdirSync(paths.installDir, { recursive: true })
    writeFileSync(join(paths.installDir, 'OLD'), 'x')
    const s = await install(deps({ npmCi }))
    expect(s.lastError).toBe(error)
    expect(existsSync(join(paths.installDir, 'OLD'))).toBe(true)
    expect(readdirSync(join(base, 'Install'))).toEqual(['.codex-cli'])
  })

  it('the error class never carries npm output', () => {
    expect(classifyNpmFailure('npm error 401 //registry.npmjs.org/:_authToken=npm_SECRET')).toBe('npm_failed')
  })

  it('a missing lockfile is refused before npm runs', async () => {
    rmSync(join(paths.pinDir, 'package-lock.json'))
    const npmCi = vi.fn(fakeNpm('0.177.4'))
    expect((await install(deps({ npmCi }))).lastError).toBe('pin_missing')
    expect(npmCi).not.toHaveBeenCalled()
  })

  it('D1: a link in place of .codex-cli is refused, npm never runs, the link and its target stay', async () => {
    const target = join(base, 'planted')
    mkdirSync(target)
    writeFileSync(join(target, 'KEEP'), 'k')
    symlinkSync(target, paths.installDir)
    const npmCi = vi.fn(fakeNpm('0.177.4'))
    expect((await install(deps({ npmCi }))).lastError).toBe('unsafe_dir')
    expect(npmCi).not.toHaveBeenCalled()
    expect(lstatSync(paths.installDir).isSymbolicLink()).toBe(true)
    expect(readdirSync(target)).toEqual(['KEEP'])
    expect(readdirSync(join(base, 'Install'))).toEqual(['.codex-cli'])
  })

  it('D1: a file in place of .codex-cli is refused', async () => {
    writeFileSync(paths.installDir, 'x')
    const npmCi = vi.fn(fakeNpm('0.177.4'))
    expect((await install(deps({ npmCi }))).lastError).toBe('unsafe_dir')
    expect(npmCi).not.toHaveBeenCalled()
    expect(readFileSync(paths.installDir, 'utf-8')).toBe('x')
  })

  it('MARVEEN_CODEX_BIN set: refused, npm never runs', async () => {
    const npmCi = vi.fn(fakeNpm('0.177.4'))
    const s = await install(deps({ env: { PATH: pathDir, MARVEEN_CODEX_BIN: '/x/codex' }, npmCi }))
    expect(s.lastError).toBe('env_override')
    expect(npmCi).not.toHaveBeenCalled()
    expect(existsSync(paths.installDir)).toBe(false)
  })

  it('one install at a time: a second call while one runs is refused (null), npm runs once', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const npmCi = vi.fn(async (cwd: string) => { await gate; return fakeNpm('0.177.4')(cwd) })
    const d = deps({ npmCi })
    const a = installCodexCli(d)
    expect(a).not.toBeNull()
    expect(installCodexCli(d)).toBeNull()
    expect((await codexCliStatus(d)).installing).toBe(true)
    release()
    const sa = await a!
    expect(npmCi).toHaveBeenCalledTimes(1)
    expect(sa.installing).toBe(false)
    // after it finished, a new install may start
    const again = installCodexCli(d)
    expect(again).not.toBeNull()
    await again
  })

  // CODEXINSTFOLLOW1214 (1): the swap's second rename fails (the staging folder is gone by then): the earlier install
  // is put back from its .old-* folder, and no .old-* is left
  it('a failed swap puts the earlier install back', async () => {
    mkdirSync(paths.installDir, { recursive: true })
    writeFileSync(join(paths.installDir, 'OLD'), 'x')
    const version = async (bin: string) => {
      if (!bin.includes('.codex-cli.tmp-')) return fakeVersion()(bin)
      const staging = bin.slice(0, bin.indexOf(`${join('node_modules', '.bin', 'codex')}`) - 1)
      const v = readFileSync(join(staging, 'VERSION'), 'utf-8')
      rmSync(staging, { recursive: true, force: true })
      return `codex-cli ${v}`
    }
    const s = await install(deps({ version }))
    expect(s.lastError).toBe('swap_failed')
    expect(readFileSync(join(paths.installDir, 'OLD'), 'utf-8')).toBe('x')
    expect(readdirSync(join(base, 'Install'))).toEqual(['.codex-cli'])
  })

  // CODEXINSTFOLLOW1214 (3): the install path answers pin_missing with a status, it does not throw
  it('a missing package.json: pin_missing with pinned null, npm never runs', async () => {
    rmSync(join(paths.pinDir, 'package.json'))
    const npmCi = vi.fn(fakeNpm('0.177.4'))
    expect(await install(deps({ npmCi }))).toMatchObject({ lastError: 'pin_missing', pinned: null, current: false })
    expect(npmCi).not.toHaveBeenCalled()
  })

  // CODEXINSTFOLLOW1214 (2): what an interrupted install left beside .codex-cli
  it('the next install sweeps .codex-cli.tmp-* and .codex-cli.old-* folders; the new install goes in', async () => {
    mkdirSync(paths.installDir, { recursive: true })
    writeFileSync(join(paths.installDir, 'OLD'), 'x')
    for (const left of ['.codex-cli.tmp-AbC123', '.codex-cli.old-4242-1797280000000']) {
      mkdirSync(join(base, 'Install', left, 'node_modules'), { recursive: true })
      writeFileSync(join(base, 'Install', left, 'node_modules', 'f'), 'x')
    }
    writeFileSync(join(base, 'Install', 'other'), 'kept')
    const s = await install(deps())
    expect(s.lastError).toBeNull()
    expect(readdirSync(join(base, 'Install')).sort()).toEqual(['.codex-cli', 'other'])
  })

  it('without .codex-cli an .old-* folder stays (it may be the only copy); a .tmp-* goes, also when the install fails', async () => {
    mkdirSync(join(base, 'Install', '.codex-cli.old-4242-1797280000000'), { recursive: true })
    mkdirSync(join(base, 'Install', '.codex-cli.tmp-AbC123'), { recursive: true })
    const s = await install(deps({ npmCi: fakeNpm('0.177.4', 1, 'npm error code ENOTFOUND') }))
    expect(s.lastError).toBe('network')
    expect(readdirSync(join(base, 'Install'))).toEqual(['.codex-cli.old-4242-1797280000000'])
  })

  it('a link named .codex-cli.tmp-* is removed as a link: its target stays', async () => {
    const target = join(base, 'target')
    mkdirSync(target)
    writeFileSync(join(target, 'keep'), 'x')
    symlinkSync(target, join(base, 'Install', '.codex-cli.tmp-link'))
    expect((await install(deps())).lastError).toBeNull()
    expect(readdirSync(join(base, 'Install'))).toEqual(['.codex-cli'])
    expect(readFileSync(join(target, 'keep'), 'utf-8')).toBe('x')
  })
})

describe('route', () => {
  beforeAll(() => {
    process.env.NODE_ENV = 'test'
    initDatabase(':memory:')
  })
  const st = vi.hoisted(() => ({ calls: 0, args: [] as unknown[][], busy: false }))
  vi.mock('../web/codex-cli.js', async (importOriginal) => {
    const orig = await importOriginal<typeof import('../web/codex-cli.js')>()
    const status = { found: true, source: 'own', path: '/x', version: '0.177.4', pinned: '0.177.4', current: true, canInstall: true, installing: false, lastError: null }
    return {
      ...orig,
      codexCliStatus: async (...a: unknown[]) => (a.length ? orig.codexCliStatus(...(a as [CodexCliDeps])) : status),
      installCodexCli: (...a: unknown[]) => {
        if (a.length) return orig.installCodexCli(...(a as [CodexCliDeps]))
        st.calls++
        st.args.push(a)
        return st.busy ? null : Promise.resolve(status)
      },
    }
  })

  const run = async (path: string, method: string, auth: Record<string, unknown> | undefined, body?: string) => {
    const { tryHandleCodexCli } = await import('../web/routes/codex-cli.js')
    let status = 0
    let out = ''
    const res = { writeHead: (s: number) => { status = s; return res }, setHeader: () => res, end: (b: string) => { out = b }, statusCode: 200, headersSent: false } as unknown as http.ServerResponse
    const { Readable } = await import('node:stream')
    const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), { headers: { 'content-type': 'application/json' }, method, url: path }) as unknown as http.IncomingMessage
    const handled = await tryHandleCodexCli({ req, res, path, method, url: new URL('http://127.0.0.1' + path), auth } as never)
    return { handled, status: status || (res as unknown as { statusCode: number }).statusCode, body: out ? JSON.parse(out) : null }
  }
  const clearUsers = () => { getDb().prepare('DELETE FROM dashboard_users').run() }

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

  it('POST install is an owner action once a login exists: the shared token and an agent token are refused, an owner session installs', async () => {
    clearUsers()
    createDashboardUser('owner', 'x'.repeat(60))
    st.calls = 0
    expect((await run('/api/codex-cli/install', 'POST', { kind: 'token' })).status).toBe(403)
    expect((await run('/api/codex-cli/install', 'POST', { kind: 'token', tokenAgent: 'samu' })).status).toBe(403)
    expect(st.calls).toBe(0)
    const ok = await run('/api/codex-cli/install', 'POST', { kind: 'session', user: 'owner' })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ ok: true, current: true })
    expect(st.calls).toBe(1)
    clearUsers()
  })

  it('first run (no dashboard login yet): the shared token installs, as on the agent-create gate; an agent token does not', async () => {
    clearUsers()
    st.calls = 0
    expect((await run('/api/codex-cli/install', 'POST', { kind: 'token', tokenAgent: 'samu' })).status).toBe(403)
    expect(st.calls).toBe(0)
    expect((await run('/api/codex-cli/install', 'POST', { kind: 'token' })).status).toBe(200)
    expect(st.calls).toBe(1)
  })

  it('a version, package name or path in the body has no effect: the install gets no argument', async () => {
    st.args = []
    const r = await run('/api/codex-cli/install', 'POST', { kind: 'session', user: 'owner' }, JSON.stringify({ version: '0.1.0', package: 'evil-codex', path: '/tmp/x', bin: '/tmp/x/codex' }))
    expect(r.status).toBe(200)
    expect(st.args).toEqual([[]])
    expect(readFileSync(join(ROOT, 'src', 'web', 'routes', 'codex-cli.ts'), 'utf-8')).not.toMatch(/readBody|readJson|req\.on\(/)
  })

  it('a second install while one runs: 409 busy', async () => {
    st.busy = true
    const r = await run('/api/codex-cli/install', 'POST', { kind: 'session', user: 'owner' })
    st.busy = false
    expect(r.status).toBe(409)
    expect(r.body).toEqual({ ok: false, error: 'busy' })
  })

  it('web.ts dispatches the route after the auth gate', () => {
    const src = readFileSync(join(ROOT, 'src', 'web.ts'), 'utf-8')
    const gate = src.indexOf('await gateRequest(req, res, url, path, method')
    const call = src.indexOf('await tryHandleCodexCli(routeCtx)')
    expect(gate).toBeGreaterThan(0)
    expect(call).toBeGreaterThan(gate)
  })
})
