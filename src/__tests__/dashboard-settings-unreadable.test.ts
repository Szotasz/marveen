// DSETTINGSREADUNREAD1220: store/dashboard-settings.json holds the external project paths AND the installed GitHub
// repos. read() took an unreadable file for {}, and every writer wrote its one change over that: one added path
// dropped the whole githubRepos list. And the installer, finding a repo's directory with an empty list, removed the
// installed repo's directory before cloning it again. Every read-modify-write now refuses an existing file that
// cannot be read as a JSON object (as setOverride does since SETOVERRIDEUNREAD1220, the JSONCLOBBER926 reader),
// and leaves the file and the disk as they were. A missing file is still the first write.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const tmp = mkdtempSync(join(tmpdir(), 'marveen-dsettings-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: tmp }))
vi.mock('../logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }, PRETTY_OPTIONS: {} }))
const execSync = vi.fn()
vi.mock('node:child_process', async (orig) => ({ ...(await orig<typeof import('node:child_process')>()), execSync }))

const settings = join(tmp, 'store', 'dashboard-settings.json')
const project = join(tmp, 'project')
const repoDir = join(tmp, 'store', 'github-repos', 'octo--tool')
mkdirSync(project, { recursive: true })

const ds = await import('../web/dashboard-settings.js')

const installed = {
  externalProjectPaths: [repoDir],
  githubRepos: [{ url: 'https://github.com/octo/tool', name: 'octo--tool', path: repoDir, installedAt: '2026-12-01T00:00:00.000Z' }],
}

beforeEach(() => {
  execSync.mockReset()
  rmSync(join(tmp, 'store'), { recursive: true, force: true })
  mkdirSync(repoDir, { recursive: true })
  writeFileSync(join(repoDir, 'marker'), 'installed')
})

const UNREADABLE: Array<[string, string]> = [
  ['not JSON', '{"githubRepos": [ {"name": "octo--tool"'],
  ['not an object', '["octo--tool"]'],
]

describe.each(UNREADABLE)('a settings file that is %s', (_what, content) => {
  beforeEach(() => writeFileSync(settings, content))
  const untouched = () => {
    expect(readFileSync(settings, 'utf-8')).toBe(content)
    expect(existsSync(join(repoDir, 'marker'))).toBe(true)
    expect(execSync).not.toHaveBeenCalled()
  }

  it('adding a path refuses and writes nothing', () => {
    expect(() => ds.addExternalProjectPath(project)).toThrow(/refusing to overwrite/)
    untouched()
  })

  it('removing a path refuses and writes nothing', () => {
    expect(() => ds.removeExternalProjectPath(repoDir)).toThrow(/refusing to overwrite/)
    untouched()
  })

  it('removing a repo refuses before its directory goes', () => {
    expect(() => ds.removeGitHubRepo('octo--tool')).toThrow(/refusing to overwrite/)
    untouched()
  })

  it('updating a repo refuses before the pull', () => {
    expect(() => ds.updateGitHubRepo('octo--tool', { runScripts: true })).toThrow(/refusing to overwrite/)
    untouched()
  })

  it('installing refuses before an existing directory is removed and before the clone', async () => {
    const result = await ds.installGitHubRepo('https://github.com/octo/tool')
    expect(result.error).toMatch(/refusing to overwrite/)
    untouched()
  })
})

describe('a settings file that breaks while a repo is being installed', () => {
  it('the install refuses at the end too, and writes nothing over it', async () => {
    writeFileSync(settings, JSON.stringify(installed))
    const broken = UNREADABLE[0][1]
    const other = join(tmp, 'store', 'github-repos', 'octo--other')
    execSync.mockImplementation(() => { mkdirSync(other, { recursive: true }); writeFileSync(settings, broken); return '' })
    const result = await ds.installGitHubRepo('https://github.com/octo/other')
    expect(execSync).toHaveBeenCalledTimes(1)
    expect(result.error).toMatch(/refusing to overwrite/)
    expect(readFileSync(settings, 'utf-8')).toBe(broken)
  })
})

describe('a readable settings file (the controls)', () => {
  it('a missing file is the first write', () => {
    expect(ds.addExternalProjectPath(project)).toEqual({ paths: [project] })
    expect(JSON.parse(readFileSync(settings, 'utf-8'))).toEqual({ externalProjectPaths: [project] })
  })

  it('adding a path keeps the installed repos', () => {
    writeFileSync(settings, JSON.stringify(installed))
    expect(ds.addExternalProjectPath(project)).toEqual({ paths: [repoDir, project] })
    expect(JSON.parse(readFileSync(settings, 'utf-8'))).toEqual({ ...installed, externalProjectPaths: [repoDir, project] })
  })

  it('removing a path keeps the installed repos', () => {
    writeFileSync(settings, JSON.stringify({ ...installed, externalProjectPaths: [repoDir, project] }))
    expect(ds.removeExternalProjectPath(project)).toEqual([repoDir])
    expect(JSON.parse(readFileSync(settings, 'utf-8'))).toEqual(installed)
  })

  it('installing an installed repo still answers so, and keeps its directory', async () => {
    writeFileSync(settings, JSON.stringify(installed))
    expect(await ds.installGitHubRepo('https://github.com/octo/tool')).toEqual({ error: 'Already installed: octo--tool' })
    expect(existsSync(join(repoDir, 'marker'))).toBe(true)
    expect(execSync).not.toHaveBeenCalled()
  })

  it('removing a repo still removes it', () => {
    writeFileSync(settings, JSON.stringify(installed))
    expect(ds.removeGitHubRepo('octo--tool')).toEqual({ ok: true })
    expect(existsSync(repoDir)).toBe(false)
    expect(JSON.parse(readFileSync(settings, 'utf-8'))).toEqual({ externalProjectPaths: [], githubRepos: [] })
  })

  it('the lists still read an unreadable file as empty (showing it writes nothing)', () => {
    writeFileSync(settings, UNREADABLE[0][1])
    expect(ds.getExternalProjectPaths()).toEqual([])
    expect(ds.getGitHubRepos()).toEqual([])
  })
})
