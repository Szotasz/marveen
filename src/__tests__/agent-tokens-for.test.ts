// AGENTTOKENS1104: AGENT_TOKENS_FOR lists the agents that run on their OWN dashboard token. A listed agent has a valid
// one or does not start; everybody else runs exactly as without the setting.
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const settings = vi.hoisted(() => ({ fleet: '0', list: '' }))
vi.mock('../settings-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../settings-store.js')>()
  return {
    ...real,
    getEffectiveSettingValue: (key: string) =>
      key === 'AGENT_TOKENS' ? settings.fleet : key === 'AGENT_TOKENS_FOR' ? settings.list : real.getEffectiveSettingValue(key),
  }
})

const T = await import('../web/agent-tokens.js')
const { MAIN_AGENT_ID } = await import('../config.js')
const { SETTINGS_REGISTRY, envValueTightens, isOverridesOnly } = await import('../config-registry.js')

const root = mkdtempSync(join(tmpdir(), 'agent-tokens-for-'))
const base = join(root, 'agents')
const main = join(root, 'store', '.dashboard-token')
const q = (s: string) => `'${s}'`
const tokenOf = (name: string) => T.agentTokenPath(name, base)
const prepare = (name: string, settingsReadable = true) => T.prepareAgentToken(name, { baseDir: base, mainTokenPath: main, settingsReadable })

beforeEach(() => {
  settings.fleet = '0'; settings.list = ''
  rmSync(base, { recursive: true, force: true })
  for (const n of ['alfa', 'beta']) {
    mkdirSync(join(base, n), { recursive: true })
    writeFileSync(join(base, n, 'CLAUDE.md'), `token: ${main}\n`)
  }
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('agentTokenMode', () => {
  it('names split on commas and blanks, any letter case; the main agent, the heartbeat and bad names never count', () => {
    expect([...T.parseAgentTokensFor(` Alfa, beta\n gamma,,../x ${MAIN_AGENT_ID} heartbeat .`)]).toEqual(['alfa', 'beta', 'gamma'])
    expect(T.parseAgentTokensFor(undefined).size).toBe(0)
  })
  it('listed wins over the fleet switch; without either it is off', () => {
    expect(T.agentTokenMode('alfa')).toBe('off')
    settings.list = 'ALFA'
    expect([T.agentTokenMode('alfa'), T.agentTokenMode('Alfa'), T.agentTokenMode('beta')]).toEqual(['listed', 'listed', 'off'])
    settings.fleet = '1'
    expect([T.agentTokenMode('alfa'), T.agentTokenMode('beta')]).toEqual(['listed', 'fleet'])
    settings.list = `${MAIN_AGENT_ID},heartbeat`
    expect([T.agentTokenMode(MAIN_AGENT_ID), T.agentTokenMode('heartbeat')]).not.toContain('listed')
  })
  it('the setting needs the owner for any change, and a .env line never counts', () => {
    const def = SETTINGS_REGISTRY.find((s) => s.key === 'AGENT_TOKENS_FOR')!
    expect([def.default, def.ownerGated, isOverridesOnly(def), envValueTightens(def, 'alfa')]).toEqual(['', true, true, false])
  })
})

describe('prepareAgentToken, a shared token file named from the home directory', () => {
  const md = join(base, 'alfa', 'CLAUDE.md')
  const read = () => readFileSync(md, 'utf-8')
  beforeEach(() => { vi.stubEnv('HOME', root); settings.list = 'alfa' })
  afterEach(() => { vi.unstubAllEnvs() })
  it.each(['~', '$HOME', '${HOME}'])('%s/: rewritten to the own file, and back to the shared one after a delisting', (home) => {
    writeFileSync(md, `curl -H "Authorization: Bearer $(cat ${home}/store/.dashboard-token)" x\n`)
    expect(prepare('alfa')).toEqual({ kind: 'own', path: tokenOf('alfa') })
    expect(read()).toBe(`curl -H "Authorization: Bearer $(cat ${tokenOf('alfa')})" x\n`)
    settings.list = ''
    expect(prepare('alfa')).toEqual({ kind: 'shared' })
    expect(read()).toBe(`curl -H "Authorization: Bearer $(cat ${main})" x\n`)
  })
  it.each(['cat "$HOME"/store/.dashboard-token', 'cat "${HOME}"/store/.dashboard-token', 'cat ~marvin/store/.dashboard-token', 'cat $HOME/"store/.dashboard-token"'])('%s: no start while it stands there', (line) => {
    writeFileSync(md, `${line}\n`)
    expect(prepare('alfa')).toMatchObject({ kind: 'refused', reason: expect.stringContaining('CLAUDE.md still names') })
    expect(read()).toBe(`${line}\n`)
  })
  it('a linked CLAUDE.md with such a path: no start', () => {
    rmSync(md)
    writeFileSync(join(root, 'linked.md'), 'cat ~/store/.dashboard-token\n')
    symlinkSync(join(root, 'linked.md'), md)
    expect(prepare('alfa')).toMatchObject({ kind: 'refused' })
  })
  it('another file is left as written, and starts', () => {
    const text = 'cat ~/store/.dashboard-token.bak ~/other/store/.dashboard-token /x/~/store/.dashboard-token store/.dashboard-token\n'
    writeFileSync(md, text)
    expect(prepare('alfa')).toMatchObject({ kind: 'own' })
    expect(read()).toBe(text)
  })
  it('an install outside the home directory has no such spelling', () => {
    vi.stubEnv('HOME', `${root.slice(0, -1)}_`) // as long as the real one: only a true prefix counts
    writeFileSync(md, 'cat ~/store/.dashboard-token\n')
    expect(prepare('alfa')).toMatchObject({ kind: 'own' })
    expect(read()).toBe('cat ~/store/.dashboard-token\n')
  })
})

describe('prepareAgentToken', () => {
  it('nobody listed: nothing is written, and the launch command gets no piece', () => {
    expect(prepare('alfa')).toEqual({ kind: 'shared' })
    expect(existsSync(tokenOf('alfa'))).toBe(false)
    expect(readFileSync(join(base, 'alfa', 'CLAUDE.md'), 'utf-8')).toBe(`token: ${main}\n`)
    expect(T.helperTokenEnv('alfa', q, base)).toBe('')
  })

  it('listed: an own token the server accepts, CLAUDE.md on it, and the launch names it; the others drop an inherited name', () => {
    settings.list = 'alfa'
    expect(prepare('alfa')).toEqual({ kind: 'own', path: tokenOf('alfa') })
    expect(T.loadAgentTokens(base).has('alfa')).toBe(true)
    expect(readFileSync(join(base, 'alfa', 'CLAUDE.md'), 'utf-8')).toBe(`token: ${tokenOf('alfa')}\n`)
    expect(T.helperTokenEnv('alfa', q, base)).toBe(`export MARVEEN_TOKEN_FILE='${tokenOf('alfa')}' && `)
    expect(prepare('beta')).toEqual({ kind: 'shared' })
    expect(existsSync(tokenOf('beta'))).toBe(false)
    expect(T.helperTokenEnv('beta', q, base)).toBe('unset MARVEEN_TOKEN_FILE && ')
  })

  it('listed with a bad token file (empty, a link, a folder, another agent\'s value): a fresh valid one', () => {
    settings.list = 'alfa beta'
    prepare('beta')
    const twin = readFileSync(tokenOf('beta'), 'utf-8')
    const bad: [string, () => void][] = [
      ['empty', () => writeFileSync(tokenOf('alfa'), '')],
      ['link', () => symlinkSync(tokenOf('beta'), tokenOf('alfa'))],
      ['folder', () => mkdirSync(tokenOf('alfa'))],
      ['twin', () => writeFileSync(tokenOf('alfa'), twin)],
    ]
    for (const [what, make] of bad) {
      rmSync(tokenOf('alfa'), { recursive: true, force: true })
      make()
      expect(prepare('alfa'), what).toEqual({ kind: 'own', path: tokenOf('alfa') })
      expect(lstatSync(tokenOf('alfa')).isFile(), what).toBe(true)
      expect(readFileSync(tokenOf('alfa'), 'utf-8'), what).not.toBe(twin)
    }
  })

  it('listed but not possible: refused with a reason, never shared', () => {
    settings.list = 'alfa gamma'
    expect(prepare('gamma')).toMatchObject({ kind: 'refused', reason: expect.stringContaining('no token of its own') })
    const md = join(base, 'alfa', 'CLAUDE.md')
    rmSync(md)
    writeFileSync(join(root, 'linked.md'), `token: ${main}\n`)
    symlinkSync(join(root, 'linked.md'), md)
    expect(prepare('alfa')).toMatchObject({ kind: 'refused', reason: expect.stringContaining('CLAUDE.md still names') })
  })

  it('taken off the list: the token file goes, and the server refuses the old token at once', () => {
    settings.list = 'alfa'
    prepare('alfa')
    const old = readFileSync(tokenOf('alfa'), 'utf-8').trim()
    const resolve = T.createAgentTokenResolver({ baseDir: base, mainToken: null, now: () => 0 })
    expect(resolve(old)).toBe('alfa')
    settings.list = ''
    expect(prepare('alfa')).toEqual({ kind: 'shared' })
    expect(existsSync(tokenOf('alfa'))).toBe(false)
    expect(resolve(old)).toBeNull()
    expect(readFileSync(join(base, 'alfa', 'CLAUDE.md'), 'utf-8')).toBe(`token: ${main}\n`)
  })

  it('taken off, but its token file cannot be removed: refused, not started on a token the server still accepts', () => {
    settings.list = 'alfa'
    prepare('alfa')
    settings.list = ''
    chmodSync(join(base, 'alfa'), 0o555)
    try {
      expect(prepare('alfa')).toMatchObject({ kind: 'refused', reason: expect.stringContaining('could not be taken away') })
    } finally { chmodSync(join(base, 'alfa'), 0o755) }
    expect(prepare('alfa')).toEqual({ kind: 'shared' })
  })

  it('an unreadable settings file: an agent that has a token file is refused and keeps it, one without starts', () => {
    settings.list = 'alfa'
    prepare('alfa')
    settings.list = ''
    expect(prepare('alfa', false)).toMatchObject({ kind: 'refused', reason: expect.stringContaining('config-overrides.json') })
    expect(existsSync(tokenOf('alfa'))).toBe(true)
    expect(prepare('beta', false)).toEqual({ kind: 'shared' })
  })

  it('the fleet switch alone: this step changes nothing', () => {
    settings.fleet = '1'
    writeFileSync(tokenOf('alfa'), 'x')
    expect(prepare('alfa')).toEqual({ kind: 'shared' })
    expect(readFileSync(tokenOf('alfa'), 'utf-8')).toBe('x')
  })
})
