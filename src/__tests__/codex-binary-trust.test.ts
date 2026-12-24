import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, chmodSync, existsSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = mkdtempSync(join(resolve('.'), '.binary-trust-'))
vi.mock('../config.js', async original => ({
  ...await original<typeof import('../config.js')>(),
  get PROJECT_ROOT() { return root }, get STORE_DIR() { return join(root, 'store') },
}))
const { readAgentEngineConfig } = await import('../web/agent-config.js')
const { validateAgentEngine, refuseAgentWritableCodexBinary } = await import('../web/agent-engine.js')
const { writeEngineBoundaryRecord } = await import('../web/agent-engine-boundary.js')
beforeEach(() => rmSync(join(root, 'store', 'agent-engine-boundary.json'), { force: true }))
afterAll(() => rmSync(root, { recursive: true, force: true }))
mkdirSync(join(root, 'agents', 'pilot'), { recursive: true })
mkdirSync(join(root, 'store'))
const tools = join(root, 'tools')
mkdirSync(tools)
const trusted = join(tools, 'codex')
const poisoned = join(root, "poison ' ; $(touch NEVER)")
for (const [path, label] of [[trusted, 'default'], [poisoned, 'poisoned']]) {
  writeFileSync(path, `#!/bin/sh\nif [ "$1" = --version ]; then echo 'codex-cli 0.177.3'; else echo '${label}'; fi\n`, { mode: 0o700 })
}
function config(extra: object) {
  writeFileSync(join(root, 'agents/pilot/agent-config.json'), JSON.stringify({ engine: 'codex', codexConfigDir: join(root, 'home'), codexSandbox: 'full-access', ...extra }))
}
function launch() {
  const selected = readAgentEngineConfig('pilot').codexBinary
  const env = { PATH: `${tools}:/usr/bin:/bin`, MARVEEN_CODEX_BIN: selected, MARVEEN_CODEX_SANDBOX: 'full-access' }
  const composed = spawnSync('/bin/bash', [resolve('scripts/codex-agent.sh'), join(root, 'home'), root], { env, encoding: 'utf8' })
  expect(composed.status, composed.stderr).toBe(0)
  const pane = spawnSync('/bin/bash', ['-c', composed.stdout], { env, encoding: 'utf8' })
  expect(pane.status, pane.stderr).toBe(0)
  return pane.stdout.trim()
}
it('positive control: valid fixture composes and executes the fake default CLI', () => {
  config({})
  expect(launch()).toBe('default')
})
it('ASSERTION RED control: agent-writable poisoned binary must never select the executable', () => {
  config({ codexBinary: poisoned })
  expect(launch()).toBe('default')
  expect(readAgentEngineConfig('pilot')).not.toHaveProperty('codexBinary')
})

it.each([null, 'relative', 42, { command: poisoned }])('ignores even malformed raw binary values: %j', codexBinary => {
  config({ codexBinary })
  expect(launch()).toBe('default')
  expect(readAgentEngineConfig('pilot')).not.toHaveProperty('codexBinary')
})

it('the boundary record selects the binary; the raw file value stays ignored; clearing it resets', () => {
  config({ codexBinary: poisoned, keep: 'unrelated' })
  const record = { engine: 'codex', codexConfigDir: join(root, 'home'), codexSandbox: 'full-access', codexIdentity: 'seat', origin: 'api' } as const
  writeEngineBoundaryRecord('pilot', { ...record, codexBinary: trusted })
  expect(launch()).toBe('default')
  expect(readAgentEngineConfig('pilot').codexBinary).toBe(trusted)
  writeEngineBoundaryRecord('pilot', record)
  expect(readAgentEngineConfig('pilot')).not.toHaveProperty('codexBinary')
})

it('the launcher refuses an absolute MARVEEN_CODEX_BIN that is not an executable file, naming it', () => {
  const missing = join(root, 'no such codex')
  const r = spawnSync('/bin/bash', [resolve('scripts/codex-agent.sh'), join(root, 'home'), root], { env: { PATH: `${tools}:/usr/bin:/bin`, MARVEEN_CODEX_BIN: missing, MARVEEN_CODEX_SANDBOX: 'full-access' }, encoding: 'utf8' })
  expect(r.status).toBe(1)
  expect(r.stderr).toContain(`configured binary is not a regular executable file: ${missing}`)
})

describe('validateAgentEngine codexBinary', () => {
  const base = { engine: 'codex', codexConfigDir: '/tmp/codex-home-x', codexSandbox: 'full-access' }
  it.each([['relative path', 'bin/codex'], ['parent segment', '/opt/../bin/codex'], ['control character', '/opt/co\u0007dex']])('refuses %s', (_, value) => {
    expect(() => validateAgentEngine({ ...base, codexBinary: value })).toThrow(/codexBinary/)
  })
  it('refuses a non-codex engine', () => {
    expect(() => validateAgentEngine({ engine: 'claude', codexBinary: '/opt/codex' })).toThrow(/only valid for engine=codex/)
  })
  it('accepts an absolute path on codex', () => {
    expect(validateAgentEngine({ ...base, codexBinary: '/opt/codex' }).codexBinary).toBe('/opt/codex')
  })
})

describe('CODEXBINWS1216 a codexBinary inside the agent workspace or codexConfigDir is refused', () => {
  const ws = join(root, 'agents', 'pilot')
  const home = join(root, 'home')
  mkdirSync(ws, { recursive: true })
  mkdirSync(home, { recursive: true })
  const refusal = /must not be inside the agent's workspace or its codexConfigDir/

  it.each([join(ws, 'codex'), join(ws, 'bin', 'x', 'codex'), ws])('refuses %s', binary => {
    expect(() => refuseAgentWritableCodexBinary(binary, [ws, home])).toThrow(refusal)
  })

  it('refuses a path inside the codexConfigDir', () => {
    expect(() => refuseAgentWritableCodexBinary(join(home, 'codex'), [ws, home])).toThrow(refusal)
  })

  it('refuses a symlink outside both roots that points into the workspace', () => {
    writeFileSync(join(ws, 'codex-real'), '#!/bin/sh\n', { mode: 0o700 })
    const link = join(tools, 'to-ws')
    symlinkSync(join(ws, 'codex-real'), link)
    expect(() => refuseAgentWritableCodexBinary(link, [ws, home])).toThrow(refusal)
  })

  it('resolves a root reached through a symlink, in both directions', () => {
    symlinkSync(ws, join(root, 'ws-link'))
    expect(() => refuseAgentWritableCodexBinary(join(ws, 'codex'), [join(root, 'ws-link')])).toThrow(refusal)
    expect(() => refuseAgentWritableCodexBinary(join(root, 'ws-link', 'codex'), [ws])).toThrow(refusal)
  })

  it('resolves a not-yet-existing path under a symlinked directory', () => {
    symlinkSync(ws, join(tools, 'dirlink'))
    expect(() => refuseAgentWritableCodexBinary(join(tools, 'dirlink', 'new', 'codex'), [ws, home])).toThrow(refusal)
  })

  function hopDirs(name: string) {
    const base = join(root, `hop-${name}`)
    const sysbin = join(base, 'sysbin')
    const opt = join(base, 'opt')
    mkdirSync(sysbin, { recursive: true })
    mkdirSync(opt)
    writeFileSync(join(sysbin, 'codex'), '#!/bin/sh\n', { mode: 0o700 })
    return { sysbin, opt }
  }

  it('refuses a path that passes through a symlink inside the workspace', () => {
    const { sysbin, opt } = hopDirs('a')
    const link = join(ws, 'link')
    try {
      symlinkSync(sysbin, link)
      symlinkSync(link, join(opt, 'x'))
      expect(() => refuseAgentWritableCodexBinary(join(opt, 'x', 'codex'), [ws, home])).toThrow(/must not be inside/)
    } finally { rmSync(link, { force: true }) }
  })

  it('refuses a path that passes through a symlink inside the codexConfigDir', () => {
    const { sysbin, opt } = hopDirs('b')
    const link = join(home, 'hlink')
    try {
      symlinkSync(sysbin, link)
      symlinkSync(link, join(opt, 'x'))
      expect(() => refuseAgentWritableCodexBinary(join(opt, 'x', 'codex'), [ws, home])).toThrow(/must not be inside/)
    } finally { rmSync(link, { force: true }) }
  })

  it('refuses a relative symlink hop into the workspace', () => {
    const { sysbin, opt } = hopDirs('c')
    const link = join(ws, 'rlink')
    try {
      // both targets relative: the link inside the workspace counts by its location, whatever its target's form
      symlinkSync(relative(ws, sysbin), link)
      symlinkSync(relative(opt, link), join(opt, 'r'))
      expect(() => refuseAgentWritableCodexBinary(join(opt, 'r', 'codex'), [ws, home])).toThrow(/must not be inside/)
    } finally { rmSync(link, { force: true }) }
  })

  it('allows a symlink chain that stays outside both roots', () => {
    const { sysbin, opt } = hopDirs('d')
    symlinkSync(sysbin, join(opt, 'y'))
    expect(() => refuseAgentWritableCodexBinary(join(opt, 'y', 'codex'), [ws, home])).not.toThrow()
  })

  it('refuses a symlink loop as a path that cannot be examined', () => {
    const { opt } = hopDirs('e')
    symlinkSync(join(opt, 'loop2'), join(opt, 'loop1'))
    symlinkSync(join(opt, 'loop1'), join(opt, 'loop2'))
    expect(() => refuseAgentWritableCodexBinary(join(opt, 'loop1', 'codex'), [ws, home])).toThrow(/cannot be examined/)
  })

  it('refuses a dangling symlink to a missing file in the workspace', () => {
    const { opt } = hopDirs('f')
    symlinkSync(join(ws, 'missing-codex'), join(opt, 'to-ws'))
    expect(() => refuseAgentWritableCodexBinary(join(opt, 'to-ws'), [ws, home])).toThrow(/must not be inside/)
  })

  it('refuses a dangling directory link to a missing workspace directory', () => {
    const { opt } = hopDirs('g')
    symlinkSync(join(ws, 'newdir'), join(opt, 'dirlink'))
    expect(() => refuseAgentWritableCodexBinary(join(opt, 'dirlink', 'codex'), [ws, home])).toThrow(/must not be inside/)
  })

  it('refuses a symlink into a workspace that does not exist yet', () => {
    const { opt } = hopDirs('h')
    const newWs = join(root, 'hop-h', 'agents', 'new')
    symlinkSync(join(newWs, 'codex'), join(opt, 'to-new'))
    expect(() => refuseAgentWritableCodexBinary(join(opt, 'to-new'), [newWs, home])).toThrow(/must not be inside/)
  })

  it('refuses a dangling symlink into the codexConfigDir', () => {
    const { opt } = hopDirs('i')
    symlinkSync(join(home, 'missing-bin', 'codex'), join(opt, 'to-home'))
    expect(() => refuseAgentWritableCodexBinary(join(opt, 'to-home'), [ws, home])).toThrow(/must not be inside/)
  })

  it('refuses a binary where a dangling codexConfigDir link points', () => {
    hopDirs('j')
    const homeLink = join(root, 'hop-j', 'home-link')
    const realHome = join(root, 'hop-j', 'real-home')
    symlinkSync(realHome, homeLink)
    expect(() => refuseAgentWritableCodexBinary(join(realHome, 'codex'), [ws, homeLink])).toThrow(/must not be inside/)
  })

  it('refuses a missing workspace entry even when the link climbs back out', () => {
    const { opt } = hopDirs('k')
    const target = [ws, 'gone', '..', '..', '..', 'hop-k', 'sysbin', 'codex'].join(sep)
    symlinkSync(target, join(opt, 'up'))
    // ws/gone is missing: whoever creates it decides where '..' leads
    expect(() => refuseAgentWritableCodexBinary(join(opt, 'up'), [ws, home])).toThrow(/must not be inside/)
  })

  it('refuses a link naming a root that does not exist yet even when the rest climbs back out', () => {
    const { opt } = hopDirs('m')
    const newWs = join(root, 'hop-m', 'new-ws')
    symlinkSync([newWs, '..', 'sysbin', 'codex'].join(sep), join(opt, 'back-out'))
    // the missing entry is the workspace itself, not its parent: whoever creates it decides where '..' leads
    expect(() => refuseAgentWritableCodexBinary(join(opt, 'back-out'), [newWs, home])).toThrow(/must not be inside/)
  })

  it('allows a dangling symlink to a missing path outside both roots', () => {
    const { opt } = hopDirs('l')
    symlinkSync(join(root, 'hop-l', 'nowhere', 'codex'), join(opt, 'out'))
    expect(() => refuseAgentWritableCodexBinary(join(opt, 'out'), [ws, home])).not.toThrow()
  })

  it('CODEXBINCASE1216 the forms with a resolved parent do not refuse a binary outside both roots', () => {
    const { opt: opt2 } = hopDirs('outside')
    writeFileSync(join(opt2, 'codex'), '#!/bin/sh\n', { mode: 0o700 })
    expect(() => refuseAgentWritableCodexBinary(join(opt2, 'codex'), [ws, home])).not.toThrow()
  })

  const caseInsensitive = existsSync(join(root, 'AGENTS'))
  describe.runIf(process.platform === 'darwin' && caseInsensitive)('CODEXBINCASE1216 letter case on a case-insensitive file system', () => {
    it('refuses a binary or a root written in another letter case', () => {
      expect(() => refuseAgentWritableCodexBinary(join(root, 'AGENTS', 'pilot', 'codex'), [ws, home])).toThrow(refusal)
      expect(() => refuseAgentWritableCodexBinary(join(ws, 'codex'), [join(root, 'AGENTS', 'pilot')])).toThrow(refusal)
    })

    it('refuses a symlink hop whose workspace link is named in another letter case', () => {
      const { sysbin, opt } = hopDirs('case')
      const link = join(ws, 'clink')
      try {
        symlinkSync(sysbin, link)
        symlinkSync(join(root, 'AGENTS', 'pilot', 'clink'), join(opt, 'x'))
        expect(() => refuseAgentWritableCodexBinary(join(opt, 'x', 'codex'), [ws, home])).toThrow(/must not be inside/)
      } finally { rmSync(link, { force: true }) }
    })
  })

  it('allows prefix siblings and the trusted binary', () => {
    for (const b of [join(root, 'agents', 'pilot-other', 'codex'), join(root, 'home2', 'codex'), trusted]) {
      expect(() => refuseAgentWritableCodexBinary(b, [ws, home])).not.toThrow()
    }
  })

  it('does nothing for an undefined binary or empty roots', () => {
    expect(() => refuseAgentWritableCodexBinary(undefined, [ws, home])).not.toThrow()
    expect(() => refuseAgentWritableCodexBinary(join(ws, 'codex'), [null, undefined, ''])).not.toThrow()
  })

  it.skipIf(process.getuid?.() === 0)('refuses a path that cannot be examined', () => {
    const locked = join(root, 'locked')
    mkdirSync(locked)
    chmodSync(locked, 0o000)
    try {
      expect(() => refuseAgentWritableCodexBinary(join(locked, 'sub', 'codex'), [ws, home])).toThrow(/codexBinary cannot be examined/)
    } finally { chmodSync(locked, 0o755) }
  })

  it('validateAgentEngine alone (no name) still accepts a path in the workspace', () => {
    expect(validateAgentEngine({ engine: 'codex', codexConfigDir: home, codexSandbox: 'full-access', codexBinary: join(ws, 'codex') }).codexBinary).toBe(join(ws, 'codex'))
  })
})
