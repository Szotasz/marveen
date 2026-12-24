import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  codexSeatConfigProfile,
  preflightCodexHome,
  renderCodexConfig,
  scaffoldCodexHome,
} from '../web/agent-engine.js'
import { logger } from '../logger.js'

// CODEXOPEN1214: the seat config.toml is seeded once. Switching an EXISTING agent's profile (closed relay <-> open
// full-access) used to keep the old profile's file: relay -> full-access stayed closed, full-access -> relay was
// refused with "delete the file". The old file is now moved aside (kept, 0600) and the chosen profile rendered fresh.

let projectRoot: string | undefined
vi.mock('../config.js', async original => {
  const config = await original<typeof import('../config.js')>()
  return { ...config, get PROJECT_ROOT() { return projectRoot ?? config.PROJECT_ROOT } }
})

let root: string
let ws: string
let home: string
const AGENT = 'profile-switch'
const relay = { profile: 'relay', agentName: AGENT } as const
const full = { profile: 'full-access', agentName: AGENT } as const
const servers = { 'aiam-blog': { command: 'node', args: ['/x/blog.mjs'] } }

beforeEach(() => {
  vi.stubEnv('HOME', '/marveen-profile-switch-fixed/user-home')
  root = mkdtempSync(join(tmpdir(), 'codex-profile-switch-'))
  mkdirSync(join(root, '.git'))
  projectRoot = join(root, 'project')
  ws = join(projectRoot, 'ws')
  home = join(root, 'home')
  mkdirSync(ws, { recursive: true })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  projectRoot = undefined
  rmSync(root, { recursive: true, force: true })
})

const configPath = () => join(home, 'config.toml')
const configToml = () => readFileSync(configPath(), 'utf8')
const backups = (profile: string) => readdirSync(home).filter((name) => name.startsWith(`config.toml.bak-${profile}-`))

describe('Codex profile switch on an existing agent (CODEXOPEN1214)', () => {
  for (const gromzo of [true, false]) {
    it(`relay -> full-access renders the open profile fresh and keeps the old file byte for byte (gromzo: ${gromzo})`, () => {
      scaffoldCodexHome(home, ws, servers, 'seat', { ...relay, gromzo })
      const edited = `${configToml()}# a hand edit\n`
      writeFileSync(configPath(), edited)
      // a hand edit can leave the file wider than 0600; the backup may hold literal values, so it is narrowed
      chmodSync(configPath(), 0o644)
      scaffoldCodexHome(home, ws, servers, 'seat', { ...full, gromzo })
      expect(configToml()).toBe(renderCodexConfig(ws, servers, { ...full, codexHome: home, gromzo }))
      expect(configToml()).toContain('sandbox_mode = "danger-full-access"')
      expect(configToml()).toContain('[mcp_servers."aiam-blog"]')
      expect(statSync(configPath()).mode & 0o777).toBe(0o600)
      const [bak, ...more] = backups('relay')
      expect(more).toEqual([])
      expect(readFileSync(join(home, bak), 'utf8')).toBe(edited)
      expect(statSync(join(home, bak)).mode & 0o777).toBe(0o600)
    })

    it(`full-access -> relay passes the engine edit's preflight and renders the closed profile fresh (gromzo: ${gromzo})`, () => {
      scaffoldCodexHome(home, ws, servers, 'seat', { ...full, gromzo })
      const before = configToml()
      // the engine edit (PUT) runs the preflight with the new profile before the start
      expect(() => preflightCodexHome(home, ws, servers, 'seat', { ...relay, gromzo })).not.toThrow()
      scaffoldCodexHome(home, ws, servers, 'seat', { ...relay, gromzo })
      expect(configToml()).toBe(renderCodexConfig(ws, servers, { ...relay, codexHome: home, gromzo }))
      expect(configToml()).not.toContain('danger-full-access')
      const [bak, ...more] = backups('full-access')
      expect(more).toEqual([])
      expect(readFileSync(join(home, bak), 'utf8')).toBe(before)
      expect(() => preflightCodexHome(home, ws, servers, 'seat', { ...relay, gromzo })).not.toThrow()
    })
  }

  it('the start alone (no preflight) switches full-access -> relay too: the move comes before the strict check', () => {
    scaffoldCodexHome(home, ws, servers, 'seat', full)
    expect(() => scaffoldCodexHome(home, ws, servers, 'seat', relay)).not.toThrow()
    expect(configToml()).toBe(renderCodexConfig(ws, servers, { ...relay, codexHome: home }))
    expect(backups('full-access').length).toBe(1)
  })

  it('a preflight switch then the start: one backup, the fresh render, and back again', () => {
    scaffoldCodexHome(home, ws, servers, 'seat', relay)
    preflightCodexHome(home, ws, servers, 'seat', full)
    expect(backups('relay').length).toBe(1)
    scaffoldCodexHome(home, ws, servers, 'seat', full)
    expect(configToml()).toBe(renderCodexConfig(ws, servers, { ...full, codexHome: home }))
    scaffoldCodexHome(home, ws, servers, 'seat', relay)
    expect(configToml()).toBe(renderCodexConfig(ws, servers, { ...relay, codexHome: home }))
    expect(backups('relay').length).toBe(1)
    expect(backups('full-access').length).toBe(1)
  })

  it('the same profile again keeps the file and its hand edits, and moves nothing', () => {
    for (const opts of [relay, full]) {
      rmSync(home, { recursive: true, force: true })
      scaffoldCodexHome(home, ws, servers, 'seat', opts)
      const edited = `${configToml()}# a hand edit\n`
      writeFileSync(configPath(), edited)
      scaffoldCodexHome(home, ws, servers, 'seat', opts)
      preflightCodexHome(home, ws, servers, 'seat', opts)
      expect(configToml()).toBe(edited)
      expect(readdirSync(home).filter((name) => name.startsWith('config.toml.bak-'))).toEqual([])
    }
  })

  // CODEXWEBSEARCH1224: the owner's web search switch, both directions.
  it('the web search switch sets the old file aside and renders the other value fresh, on and off', () => {
    const on = { ...relay, webSearch: true } as const
    scaffoldCodexHome(home, ws, servers, 'seat', relay)
    const off = `${configToml()}# a hand edit\n`
    writeFileSync(configPath(), off)
    preflightCodexHome(home, ws, servers, 'seat', on)
    scaffoldCodexHome(home, ws, servers, 'seat', on)
    expect(configToml()).toBe(renderCodexConfig(ws, servers, { ...on, codexHome: home }))
    expect(configToml().split('\n').filter(line => line.includes('web_search'))).toEqual(['web_search = "cached"'])
    const [bak, ...more] = backups('relay')
    expect(more).toEqual([])
    expect(readFileSync(join(home, bak), 'utf8')).toBe(off)
    expect(statSync(join(home, bak)).mode & 0o777).toBe(0o600)

    scaffoldCodexHome(home, ws, servers, 'seat', on)
    expect(backups('relay')).toHaveLength(1)
    scaffoldCodexHome(home, ws, servers, 'seat', relay)
    expect(configToml()).toBe(renderCodexConfig(ws, servers, { ...relay, codexHome: home }))
    expect(backups('relay')).toHaveLength(2)
  })

  it.each(['web_search = "live"', 'web_search = "indexed"', 'web_search = true', ''])('any other web search line (%s) is refused in both positions, never set aside', (line) => {
    for (const webSearch of [false, true]) {
      rmSync(home, { recursive: true, force: true })
      scaffoldCodexHome(home, ws, servers, 'seat', { ...relay, webSearch })
      const edited = configToml().replace(/^web_search = .*$/m, line)
      writeFileSync(configPath(), edited)
      expect(() => scaffoldCodexHome(home, ws, servers, 'seat', { ...relay, webSearch })).toThrow(/web search/)
      expect(configToml()).toBe(edited)
      expect(backups('relay')).toEqual([])
    }
  })

  it('both rendered values in one file are refused, not set aside', () => {
    scaffoldCodexHome(home, ws, servers, 'seat', relay)
    const both = `web_search = "cached"\n${configToml()}`
    writeFileSync(configPath(), both)
    for (const webSearch of [false, true]) expect(() => scaffoldCodexHome(home, ws, servers, 'seat', { ...relay, webSearch })).toThrow(/web search/)
    expect(configToml()).toBe(both)
  })

  it('a full-access config never carries a web search line, switch or not', () => {
    expect(renderCodexConfig(ws, servers, { ...full, codexHome: home, webSearch: true })).not.toContain('web_search')
  })

  it('a file that names neither profile is left as it is', () => {
    mkdirSync(home, { recursive: true })
    const own = 'model = "x"\n\n[mcp_servers]\n'
    writeFileSync(configPath(), own)
    scaffoldCodexHome(home, ws, servers, 'seat', full)
    expect(configToml()).toBe(own)
    expect(readdirSync(home).filter((name) => name.startsWith('config.toml.bak-'))).toEqual([])
  })

  it('never moves the shared seat file under the overrides identity', () => {
    mkdirSync(home, { recursive: true })
    const seat = renderCodexConfig(ws, servers, { ...full, codexHome: home })
    writeFileSync(configPath(), seat)
    try { scaffoldCodexHome(home, ws, servers, 'overrides', relay) } catch { /* the strict check may refuse it */ }
    try { preflightCodexHome(home, ws, servers, 'overrides', relay) } catch { /* the strict check may refuse it */ }
    expect(configToml()).toBe(seat)
    expect(readdirSync(home).filter((name) => name.startsWith('config.toml.bak-'))).toEqual([])
  })

  it('refuses a link in place of config.toml, and moves neither the link nor its target', () => {
    scaffoldCodexHome(home, ws, servers, 'seat', relay)
    const target = join(root, 'elsewhere.toml')
    writeFileSync(target, configToml())
    rmSync(configPath())
    symlinkSync(target, configPath())
    const before = readFileSync(target, 'utf8')
    expect(() => scaffoldCodexHome(home, ws, servers, 'seat', full)).toThrow(/not a plain file/)
    expect(() => preflightCodexHome(home, ws, servers, 'seat', full)).toThrow(/not a plain file/)
    expect(readFileSync(target, 'utf8')).toBe(before)
    expect(readFileSync(configPath(), 'utf8')).toBe(before)
    expect(readdirSync(home).filter((name) => name.startsWith('config.toml.bak-'))).toEqual([])
  })

  it('reads the profile from the top-level sandbox_mode only', () => {
    const relayToml = renderCodexConfig(ws, servers, { ...relay, codexHome: home })
    const fullToml = renderCodexConfig(ws, servers, { ...full, codexHome: home })
    expect(codexSeatConfigProfile(relayToml)).toBe('relay')
    expect(codexSeatConfigProfile(fullToml)).toBe('full-access')
    expect(codexSeatConfigProfile(fullToml.replace(/\n/g, '\r\n'))).toBe('full-access')
    // workspace-write without the relay permission profile is not the relay render
    expect(codexSeatConfigProfile('sandbox_mode = "workspace-write"\n')).toBe(null)
    // a comment, a table value or a second sandbox_mode does not decide it
    expect(codexSeatConfigProfile('# sandbox_mode = "danger-full-access"\n')).toBe(null)
    expect(codexSeatConfigProfile('sandbox_mode = "danger-full-access" # opened by hand\n')).toBe('full-access')
    expect(codexSeatConfigProfile('[x]\nsandbox_mode = "danger-full-access"\n')).toBe(null)
    expect(codexSeatConfigProfile('sandbox_mode = "danger-full-access"\nsandbox_mode = "workspace-write"\n')).toBe(null)
  })

  it('warns when a relay shim entry has no approval line and the upgrade did not recognise it (Samu, #3540)', () => {
    const warn = vi.spyOn(logger, 'warn')
    const gromzo = { ...relay, gromzo: true }
    mkdirSync(home, { recursive: true, mode: 0o700 })
    const crlf = renderCodexConfig(ws, servers, { ...gromzo, codexHome: home })
      .replace('\ndefault_tools_approval_mode = "approve"\n', '\n').replace(/\n/g, '\r\n')
    writeFileSync(configPath(), crlf, { mode: 0o600 })
    expect(() => preflightCodexHome(home, ws, servers, 'seat', gromzo)).not.toThrow()
    expect(warn.mock.calls.some(([, msg]) => typeof msg === 'string' && msg.includes('has no default_tools_approval_mode = "approve" line'))).toBe(true)
    warn.mockClear()
    rmSync(configPath())
    scaffoldCodexHome(home, ws, servers, 'seat', gromzo)
    preflightCodexHome(home, ws, servers, 'seat', gromzo)
    expect(warn.mock.calls.some(([, msg]) => typeof msg === 'string' && msg.includes('has no default_tools_approval_mode'))).toBe(false)
  })
})
