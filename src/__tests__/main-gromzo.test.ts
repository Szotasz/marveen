// GROMZOMAINAGENT1106 phase 1: the main agent's launch side of Gromzo.
//  - the .env token writer (only the gromzo id, atomic, mode kept, refuses an ambiguous file);
//  - switchMainGromzoOn: the marketplace first, .env only after it;
//  - restartMainAfterMxdReload: an observable signal (mxd answers, the main slug not held), never forced;
//  - the shell launcher helpers and their TS twin agree on the same inputs;
//  - the recovery respawn exports MXD_AGENT/MXD_SCOPE only when it carries the gromzo id.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readMainGromzoToken, setMainGromzoToken, switchMainGromzoOn, switchMainGromzoOff,
  restartMainAfterMxdReload, restartMainForGromzoNow, mainGromzoLaunchState, resetMainGromzoLaunchState,
  mainGromzoPanelState, mainInMxdOf, mainSessionLoadsGromzo,
} from '../web/main-gromzo.js'
import { filterMainGromzoIds, mainGromzoEnv, mainGromzoSlug, MAIN_GROMZO_PLUGIN_ID } from '../web/main-gromzo-launch.js'
import { buildMainSessionRespawnCmd } from '../web/channel-monitor.js'
import { mainConfigDecisionForTest } from '../web/main-config-decision.js'

const ROOT = join(__dirname, '..', '..')
const GZ = MAIN_GROMZO_PLUGIN_ID
const SLACK = 'slack-channel@marveen-local'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'main-gromzo-')); resetMainGromzoLaunchState() })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const envPath = () => join(dir, '.env')
const env = () => readFileSync(envPath(), 'utf-8')

describe('the .env token writer', () => {
  it('adds the id to an existing line, keeping the other ids, the other lines and the mode', () => {
    writeFileSync(envPath(), `A=1\nCHANNEL_PLUGINS_EXTRA=${SLACK}\nB=2\n`, { mode: 0o640 })
    chmodSync(envPath(), 0o640)
    expect(setMainGromzoToken(dir, true)).toEqual({ ok: true, changed: true })
    expect(env()).toBe(`A=1\nCHANNEL_PLUGINS_EXTRA=${SLACK} ${GZ}\nB=2\n`)
    expect(statSync(envPath()).mode & 0o777).toBe(0o640)
    expect(readMainGromzoToken(dir)).toEqual({ ok: true, on: true, ids: [SLACK, GZ] })
  })

  it('appends a new line before the final newline when the key is missing', () => {
    writeFileSync(envPath(), 'A=1\n')
    setMainGromzoToken(dir, true)
    expect(env()).toBe(`A=1\nCHANNEL_PLUGINS_EXTRA=${GZ}\n`)
  })

  it('creates .env with mode 600 when there is none', () => {
    setMainGromzoToken(dir, true)
    expect(env()).toBe(`CHANNEL_PLUGINS_EXTRA=${GZ}\n`)
    expect(statSync(envPath()).mode & 0o777).toBe(0o600)
  })

  it('is idempotent: a second on, or off when absent, does not touch the file', () => {
    writeFileSync(envPath(), `CHANNEL_PLUGINS_EXTRA=${GZ}\n`)
    const before = statSync(envPath()).mtimeMs
    expect(setMainGromzoToken(dir, true)).toEqual({ ok: true, changed: false })
    writeFileSync(join(dir, 'other'), '')
    expect(statSync(envPath()).mtimeMs).toBe(before)
    rmSync(envPath())
    expect(setMainGromzoToken(dir, false)).toEqual({ ok: true, changed: false })
    expect(existsSync(envPath())).toBe(false)
  })

  it('removes only the gromzo id, and drops the line when it was the last one', () => {
    writeFileSync(envPath(), `A=1\nCHANNEL_PLUGINS_EXTRA=${SLACK} ${GZ}\n`)
    setMainGromzoToken(dir, false)
    expect(env()).toBe(`A=1\nCHANNEL_PLUGINS_EXTRA=${SLACK}\n`)
    writeFileSync(envPath(), `A=1\nCHANNEL_PLUGINS_EXTRA=${GZ}\nB=2\n`)
    setMainGromzoToken(dir, false)
    expect(env()).toBe('A=1\nB=2\n')
  })

  it('refuses a key that appears twice, or a quoted value, and writes nothing', () => {
    for (const text of [
      `CHANNEL_PLUGINS_EXTRA=${SLACK}\nCHANNEL_PLUGINS_EXTRA=\n`,
      `CHANNEL_PLUGINS_EXTRA="${SLACK}"\n`,
      `CHANNEL_PLUGINS_EXTRA='${SLACK}'\n`,
    ]) {
      writeFileSync(envPath(), text)
      expect(setMainGromzoToken(dir, true)).toEqual({ ok: false, code: 'env_ambiguous' })
      expect(env()).toBe(text)
    }
  })

  it('leaves no temp file behind', () => {
    writeFileSync(envPath(), 'A=1\n')
    setMainGromzoToken(dir, true)
    setMainGromzoToken(dir, false)
    expect(execFileSync('ls', ['-A', dir], { encoding: 'utf-8' }).trim()).toBe('.env')
  })
})

describe('switchMainGromzoOn / Off', () => {
  function stage(home: string) {
    const root = join(home, 'marveen-local-plugins', 'gromzo')
    mkdirSync(join(root, '.claude-plugin'), { recursive: true })
    mkdirSync(join(root, 'gromzo-channel', '.claude-plugin'), { recursive: true })
    writeFileSync(join(root, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'gromzo-local' }))
    writeFileSync(join(root, 'gromzo-channel', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'gromzo-channel', version: '0.3.7' }))
    mkdirSync(join(home, '.claude', 'plugins'), { recursive: true })
  }

  it('no staged plugin: marketplace_failed, and .env is not written', () => {
    const home = join(dir, 'home'); mkdirSync(home)
    writeFileSync(envPath(), 'A=1\n')
    expect(switchMainGromzoOn(dir, home)).toBe('marketplace_failed')
    expect(env()).toBe('A=1\n')
    expect(mainGromzoLaunchState()).toBe('marketplace_failed')
  })

  it('staged plugin: registers it in the SHARED ~/.claude/plugins, then writes the id', () => {
    const home = join(dir, 'home'); stage(home)
    writeFileSync(envPath(), 'A=1\n')
    expect(switchMainGromzoOn(dir, home)).toBeNull()
    expect(env()).toBe(`A=1\nCHANNEL_PLUGINS_EXTRA=${GZ}\n`)
    expect(readFileSync(join(home, '.claude', 'plugins', 'known_marketplaces.json'), 'utf-8')).toContain('gromzo-local')
  })

  it('an ambiguous .env after a good marketplace: env_failed', () => {
    const home = join(dir, 'home'); stage(home)
    writeFileSync(envPath(), 'CHANNEL_PLUGINS_EXTRA=\nCHANNEL_PLUGINS_EXTRA=\n')
    expect(switchMainGromzoOn(dir, home)).toBe('env_failed')
  })

  it('off removes the id only', () => {
    writeFileSync(envPath(), `CHANNEL_PLUGINS_EXTRA=${SLACK} ${GZ}\n`)
    expect(switchMainGromzoOff(dir)).toBeNull()
    expect(env()).toBe(`CHANNEL_PLUGINS_EXTRA=${SLACK}\n`)
  })
})

describe('restartMainAfterMxdReload', () => {
  function deps(statuses: Array<object | Error>, allow = true) {
    const calls = { status: 0, gate: 0, restart: 0 }
    return {
      calls,
      d: {
        status: async () => {
          const r = statuses[Math.min(calls.status++, statuses.length - 1)]
          if (r instanceof Error) throw r
          return r as { ok?: unknown, running?: unknown, held_agents?: unknown }
        },
        gate: async () => { calls.gate++; return { allow } },
        restart: async () => { calls.restart++; return { ok: true } },
        sleep: async () => {},
        mainSlug: 'marveen',
      },
    }
  }

  it('waits through the reload (throws, not running) and restarts once mxd answers', async () => {
    const { d, calls } = deps([new Error('reloading'), { ok: true, running: false }, { ok: true, running: true, held_agents: [] }])
    expect(await restartMainAfterMxdReload(d)).toBe('restarted')
    expect(calls).toEqual({ status: 3, gate: 1, restart: 1 })
  })

  it('a held main slug: no gate, no restart', async () => {
    const { d, calls } = deps([{ ok: true, running: true, held_agents: ['marveen'] }])
    expect(await restartMainAfterMxdReload(d)).toBe('held')
    expect(calls.gate + calls.restart).toBe(0)
  })

  it('another slug held: the main restarts', async () => {
    const { d } = deps([{ ok: true, running: true, held_agents: ['samu'] }])
    expect(await restartMainAfterMxdReload(d)).toBe('restarted')
  })

  it('a busy pane (gate 409): restart_waiting, never forced', async () => {
    const { d, calls } = deps([{ ok: true, running: true }], false)
    expect(await restartMainAfterMxdReload(d)).toBe('restart_waiting')
    expect(calls.restart).toBe(0)
    expect(mainGromzoLaunchState()).toBe('restart_waiting')
  })

  it('mxd never answers: restart_failed after a bounded wait, no restart', async () => {
    const { d, calls } = deps([new Error('down')])
    expect(await restartMainAfterMxdReload(d)).toBe('restart_failed')
    expect(calls.status).toBe(30)
    expect(calls.restart).toBe(0)
  })

  it('the panel restart: a failing restart is restart_failed', async () => {
    expect(await restartMainForGromzoNow({ gate: async () => ({ allow: true }), restart: async () => ({ ok: false }) })).toBe('restart_failed')
  })

  // What mxd says about its agents: null while it starts them, then the ones it runs.
  const up = (running: string[] | null, held: string[] = []) => ({ ok: true, running: true, agents: { running }, ...(held.length ? { held_agents: held } : {}) })

  it('mxd up but still starting its agents: waits, and restarts once the main one runs', async () => {
    const { d, calls } = deps([up(null), up(null), up(['marveen', 'samu'])])
    expect(await restartMainAfterMxdReload(d)).toBe('restarted')
    expect(calls).toEqual({ status: 3, gate: 1, restart: 1 })
  })

  it('the held list from before the approval does not decide while mxd starts its agents', async () => {
    const { d, calls } = deps([up(null, ['marveen']), up(['marveen'])])
    expect(await restartMainAfterMxdReload(d)).toBe('restarted')
    expect(calls).toEqual({ status: 2, gate: 1, restart: 1 })
  })

  it('agents started and the main one held: held at once, no restart', async () => {
    const { d, calls } = deps([up(['samu'], ['marveen'])])
    expect(await restartMainAfterMxdReload(d)).toBe('held')
    expect(calls).toEqual({ status: 1, gate: 0, restart: 0 })
  })

  it('still starting at the end of the wait, and held: held, no restart', async () => {
    const { d, calls } = deps([up(null, ['marveen'])])
    expect(await restartMainAfterMxdReload(d)).toBe('held')
    expect(calls).toEqual({ status: 30, gate: 0, restart: 0 })
  })

  it('still starting at the end of the wait, not held: restarts (the plugin keeps trying), and the row still waits', async () => {
    const { d, calls } = deps([up(null)])
    expect(await restartMainAfterMxdReload(d)).toBe('restarted')
    expect(calls).toEqual({ status: 30, gate: 1, restart: 1 })
    expect(mainGromzoPanelState(true, true, mainGromzoLaunchState(), mainInMxdOf(up(null), 'marveen'))).toBe('waiting_mxd')
  })

  it('agents started without the main one: waits for it, and never restarts for nothing', async () => {
    const late = deps([up(['samu']), up(['samu', 'marveen'])])
    expect(await restartMainAfterMxdReload(late.d)).toBe('restarted')
    expect(late.calls).toEqual({ status: 2, gate: 1, restart: 1 })
    const { d, calls } = deps([up(['samu'])])
    expect(await restartMainAfterMxdReload(d)).toBe('idle')
    expect(calls).toEqual({ status: 30, gate: 0, restart: 0 })
    expect(mainGromzoPanelState(true, false, mainGromzoLaunchState(), mainInMxdOf(up(['samu']), 'marveen'))).toBe('waiting_mxd')
  })

  it('an mxd that does not say which agents it runs: its first answer decides, as before', async () => {
    for (const agents of [undefined, {}, { held: [] }]) {
      const go = deps([{ ok: true, running: true, agents }])
      expect(await restartMainAfterMxdReload(go.d)).toBe('restarted')
      expect(go.calls).toEqual({ status: 1, gate: 1, restart: 1 })
      const held = deps([{ ok: true, running: true, agents, held_agents: ['marveen'] }])
      expect(await restartMainAfterMxdReload(held.d)).toBe('held')
      expect(held.calls).toEqual({ status: 1, gate: 0, restart: 0 })
    }
  })

  it('switched off (or restarted by hand) during the wait: that restart is the only one', async () => {
    const { d, calls } = deps([up(null)])
    let naps = 0
    d.sleep = async () => { if (++naps === 4) await restartMainForGromzoNow(d) }
    expect(await restartMainAfterMxdReload(d)).toBe('restarted')
    expect(calls).toEqual({ status: 3, gate: 1, restart: 1 })
  })

  it('a later wait takes over from an earlier one: the earlier one decides nothing', async () => {
    const { d, calls } = deps([up(null), up(['marveen'])])
    let go = () => {}
    const reloaded = new Promise<void>((r) => { go = r })
    let second: Promise<unknown> | undefined
    d.sleep = async () => { if (calls.status === 1 && !second) second = restartMainAfterMxdReload({ ...d, sleep: () => reloaded }) }
    expect(await restartMainAfterMxdReload(d)).toBe('waiting_mxd')
    expect(calls).toEqual({ status: 1, gate: 0, restart: 0 })
    go()
    expect(await second).toBe('restarted')
    expect(calls).toEqual({ status: 2, gate: 1, restart: 1 })
  })
})

describe('mainInMxdOf: where the main agent stands in one status answer', () => {
  const of = (r: object) => mainInMxdOf(r, 'marveen')
  it('runs it, does not, or has not started its agents yet; held beside it', () => {
    expect(of({ ok: true, running: true, agents: { running: ['samu', 'marveen'] } })).toEqual({ running: true, held: false })
    expect(of({ ok: true, running: true, agents: { running: ['samu'] }, held_agents: ['marveen'] })).toEqual({ running: false, held: true })
    expect(of({ ok: true, running: true, agents: { running: null }, held_agents: ['samu'] })).toEqual({ running: null, held: false })
  })

  it('an older mxd (no agents, or no running in it) and no usable answer say nothing: not the same as still starting', () => {
    for (const r of [
      { ok: true, running: true }, { ok: true, running: true, agents: null }, { ok: true, running: true, agents: {} },
      { ok: true, running: true, agents: { running: 'marveen' } }, { ok: false, running: true, agents: { running: [] } },
      { ok: true, running: false, agents: { running: [] } },
    ]) expect(of(r), JSON.stringify(r)).toBeNull()
  })
})

describe('the shell launcher helpers and their TS twin', () => {
  let server: Server
  let sock: string
  let plainFile: string
  let readOnlyFile: string
  beforeEach(async () => {
    sock = join(dir, 'a.sock')
    server = createServer()
    await new Promise<void>((res) => server.listen(sock, res))
    plainFile = join(dir, 'plain'); writeFileSync(plainFile, '')
    readOnlyFile = join(dir, 'ro'); writeFileSync(readOnlyFile, ''); chmodSync(readOnlyFile, 0o400)
  })
  afterEach(async () => { await new Promise<void>((res) => server.close(() => res())) })

  // Under a UTF-8 locale on purpose: macOS /bin/bash 3.2 then lets [a-z] match 'B' and accented letters
  // (measured 2026-11-06), and the launchers run with the owner's locale.
  function sh(fn: string, sockPath: string, main: string, ids: string[], locale = 'en_US.UTF-8'): string {
    return execFileSync('/bin/bash', ['-c', `. "$1"; shift; ${fn} "$@"`, 'x', join(ROOT, 'scripts', 'main-gromzo-launch.sh'), main, ...ids], {
      encoding: 'utf-8', env: { ...process.env, MAIN_GROMZO_SOCK_PATH: sockPath, LC_ALL: locale },
    })
  }

  const mains = ['', 'marveen', 'x-1', 'Marveen', 'B', 'a'.repeat(32), 'a'.repeat(33), 'bad name', 'é', 'aé', 'ß']
  const idSets = [[], [GZ], [SLACK], [SLACK, GZ], [GZ, SLACK, 'telegram@x']]

  it('filter and env agree for every slug, id set and socket, with and without mxd\'s tokens dir', () => {
    let rows = 0
    // MXDAGENTSOCKID1106: once without the tokens dir (an older mxd), once with it (the token path is exported).
    for (const tokensDir of [false, true]) {
      if (tokensDir) mkdirSync(join(dir, 'tokens'))
      for (const path of [() => sock, () => join(dir, 'missing.sock'), () => plainFile, () => readOnlyFile]) {
        for (const main of mains) {
          for (const ids of idSets) {
            const p = path()
            const tsIds = filterMainGromzoIds(main, ids, p)
            expect(sh('main_gromzo_filter_ids', p, main, ids), `${p} ${main} ${ids}`).toBe(tsIds.join(' '))
            expect(sh('main_gromzo_env', p, main, tsIds), `${p} ${main} ${ids} ${tokensDir}`).toBe(mainGromzoEnv(main, tsIds, p))
            rows++
          }
        }
      }
    }
    expect(rows).toBe(2 * 4 * mains.length * idSets.length)
  })

  it('MXDAGENTSOCKID1106: the token path goes in with the tokens dir, and nothing without it', () => {
    expect(sh('main_gromzo_env', sock, 'x-1', [GZ])).toBe('export MXD_AGENT="x-1" && export MXD_SCOPE="both" && ')
    mkdirSync(join(dir, 'tokens'))
    const want = `export MXD_AGENT="x-1" && export MXD_SCOPE="both" && export MXD_AGENT_TOKEN_FILE="${join(dir, 'tokens', 'x-1.token')}" && `
    expect(sh('main_gromzo_env', sock, 'x-1', [GZ])).toBe(want)
    expect(mainGromzoEnv('x-1', [GZ], sock)).toBe(want)
  })

  it('the slug rule holds under the C locale too', () => {
    for (const main of mains) expect(sh('main_gromzo_env', sock, main, [GZ], 'C'), main).toBe(mainGromzoEnv(main, [GZ], sock))
  })

  it('a usable socket and a good slug keep the id and export the slug', () => {
    expect(filterMainGromzoIds('', [SLACK, GZ], sock)).toEqual([SLACK, GZ])
    // The test's own socket, never the default: on a host with a live mxd the default's tokens dir adds the token path.
    expect(mainGromzoEnv('', [GZ], sock)).toBe('export MXD_AGENT="marveen" && export MXD_SCOPE="both" && ')
  })

  it('no socket, or a bad slug, drops only the gromzo id', () => {
    expect(filterMainGromzoIds('marveen', [SLACK, GZ], join(dir, 'missing.sock'))).toEqual([SLACK])
    expect(filterMainGromzoIds('Marveen', [SLACK, GZ], sock)).toEqual([SLACK])
    expect(mainGromzoSlug('a'.repeat(33))).toBeNull()
  })
})

describe('the recovery respawn (channel-monitor)', () => {
  const base = {
    claudePath: '/usr/local/bin/claude', pluginId: 'telegram@claude-plugins-official', model: 'claude-opus-5',
    continueSession: false, config: mainConfigDecisionForTest(),
    channelStateEnv: { name: 'TELEGRAM_STATE_DIR', dir: '/opt/m/.claude/channels/telegram' },
  }

  it('with the gromzo id: exports the main slug and scope both, before claude starts', () => {
    // gromzoTokenFile given: absent, the token file is looked up next to the default (live) mxd socket.
    const cmd = buildMainSessionRespawnCmd({ ...base, extraPluginIds: [SLACK, GZ], mainAgentId: 'x-1', gromzoTokenFile: null })
    const at = cmd.indexOf('export MXD_AGENT="x-1" MXD_SCOPE="both"')
    expect(at).toBeGreaterThan(-1)
    expect(at).toBeLessThan(cmd.indexOf('/usr/local/bin/claude'))
    expect(cmd).toContain(`plugin:${GZ}`)
  })

  it('MXDAGENTSOCKID1106: the token path, before claude starts, on the shared AND the isolated config', () => {
    for (const config of [mainConfigDecisionForTest(), mainConfigDecisionForTest({ isolatedConfigDir: '/opt/m/.channels-config', fleetToken: true })]) {
      const cmd = buildMainSessionRespawnCmd({ ...base, config, extraPluginIds: [GZ], mainAgentId: 'x-1', gromzoTokenFile: '/run/marveen-mxd/tokens/x-1.token' })
      const at = cmd.indexOf('export MXD_AGENT_TOKEN_FILE="/run/marveen-mxd/tokens/x-1.token"')
      expect(at).toBeGreaterThan(cmd.indexOf('export MXD_AGENT="x-1"'))
      expect(at).toBeLessThan(cmd.indexOf('/usr/local/bin/claude'))
    }
    // No tokens dir (an older mxd): no path, so the plugin never waits for a file that does not come.
    expect(buildMainSessionRespawnCmd({ ...base, extraPluginIds: [GZ], mainAgentId: 'x-1', gromzoTokenFile: null })).not.toContain('MXD_AGENT_TOKEN_FILE')
  })

  it('without it, or with a bad slug: no MXD_ export at all', () => {
    expect(buildMainSessionRespawnCmd({ ...base, extraPluginIds: [SLACK], mainAgentId: 'x-1' })).not.toContain('MXD_')
    expect(buildMainSessionRespawnCmd({ ...base, extraPluginIds: [GZ], mainAgentId: 'Bad' })).not.toContain('MXD_')
  })

  it('the three respawn sites read the extras through the gromzo filter', () => {
    const src = readFileSync(join(ROOT, 'src', 'web', 'channel-monitor.ts'), 'utf-8')
    expect(src).toContain("return filterMainGromzoIds(readMainAgentIdRaw(projectRoot), readEnvValue(projectRoot, 'CHANNEL_PLUGINS_EXTRA')")
  })
})

// MXDAGENTSOCKID1106, the release lock (Dani 71379, Samu 71381): once an agent is protected, a launcher that does
// not export MXD_AGENT_TOKEN_FILE gets token_required for good. All six launchers of a Gromzo agent go through one
// of the three exporting builders measured above; this pins that none bypasses them.
describe('MXDAGENTSOCKID1106: every launcher of a Gromzo agent exports the token path', () => {
  const read = (...p: string[]) => readFileSync(join(ROOT, ...p), 'utf-8')
  it('the three shell launchers of the main session put main_gromzo_env into their launch', () => {
    for (const f of ['channels.sh', 'channel-watchdog.sh', 'stuck-modal-guard.sh']) {
      const src = read('scripts', f)
      expect(src, f).toMatch(/GROMZO_ENV="\$\(main_gromzo_env /)
      expect(src.match(/\$\{?GROMZO_ENV\}?/g)?.length ?? 0, `${f}: GROMZO_ENV used in the launch`).toBeGreaterThanOrEqual(1)
    }
    expect(read('scripts', 'main-gromzo-launch.sh')).toContain("[ -z \"$tf\" ] || printf 'export MXD_AGENT_TOKEN_FILE=\"%s\" && ' \"$tf\"")
  })
  it('the TS respawn (shared and isolated config) and the sub-agent launch', () => {
    const cm = read('src', 'web', 'channel-monitor.ts')
    expect(cm).toContain("const gromzoToken = gromzoSlug ? gromzoTokenExport(opts.gromzoTokenFile !== undefined ? opts.gromzoTokenFile : gromzoTokenFile(gromzoSlug)) : ''")
    expect(cm).toContain("...(gromzoToken ? [`&& ${gromzoToken.replace(/ && $/, '')}`] : []),")
    expect(read('src', 'web', 'agent-process.ts')).toContain('? { slug: name, sockUsable: mxdAgentSockUsable(), tokenFile: gromzoTokenFile(name) }')
    expect(read('src', 'web', 'agent-extra-channels.ts')).toContain('export MXD_SCOPE="${gromzoScope}" && ${gromzoTokenExport(gromzoFor.tokenFile ?? null)}`')
  })
  it('no other place builds a gromzo MXD_AGENT export', () => {
    const files = execFileSync('git', ['-C', ROOT, 'grep', '-l', 'export MXD_AGENT=', '--', 'src', 'scripts', ':!src/__tests__'], { encoding: 'utf-8' }).split('\n').filter(Boolean).sort()
    expect(files).toEqual(['scripts/main-gromzo-launch.sh', 'src/web/agent-extra-channels.ts', 'src/web/channel-monitor.ts', 'src/web/main-gromzo-launch.ts'])
  })
})

describe('the main row on the panel: observed, not assumed', () => {
  it('reads only yes/no from the pane start command', () => {
    expect(mainSessionLoadsGromzo('s', () => `claude --channels plugin:telegram@x plugin:${GZ} --settings x`)).toBe(true)
    expect(mainSessionLoadsGromzo('s', () => 'claude --channels plugin:telegram@x')).toBe(false)
    expect(mainSessionLoadsGromzo('s', () => '')).toBeNull()
    expect(mainSessionLoadsGromzo('s', () => { throw new Error('no session') })).toBeNull()
  })

  it('the .env id against the running session (the VPS case: id on, never restarted)', () => {
    expect(mainGromzoPanelState(true, true, 'idle')).toBe('running')
    expect(mainGromzoPanelState(true, false, 'idle')).toBe('restart_waiting')
    expect(mainGromzoPanelState(false, true, 'idle')).toBe('restart_waiting')
    expect(mainGromzoPanelState(false, false, 'idle')).toBe('idle')
    expect(mainGromzoPanelState(true, null, 'idle')).toBe('on_unknown')
    expect(mainGromzoPanelState(false, null, 'idle')).toBe('idle')
  })

  it('a run in progress or stopped says so; a stale restart_waiting gives way to the observation', () => {
    for (const run of ['waiting_mxd', 'held', 'marketplace_failed', 'env_failed'] as const) {
      expect(mainGromzoPanelState(true, true, run)).toBe(run)
    }
    expect(mainGromzoPanelState(true, true, 'restart_waiting')).toBe('running')
    expect(mainGromzoPanelState(true, true, 'restarted')).toBe('running')
    expect(mainGromzoPanelState(true, false, 'restart_failed')).toBe('restart_failed')
    expect(mainGromzoPanelState(true, true, 'restart_failed')).toBe('running')
  })

  const runs = { running: true, held: false }
  const held = { running: false, held: true }
  const starting = { running: null, held: false }
  const absent = { running: false, held: false }

  it('on, and mxd does not run the main agent: never "running"; held also after a dashboard restart', () => {
    for (const loaded of [true, false]) {
      for (const run of ['idle', 'restarted', 'restart_waiting'] as const) {
        expect(mainGromzoPanelState(true, loaded, run, held), run).toBe('held')
        expect(mainGromzoPanelState(true, loaded, run, { running: null, held: true }), run).toBe('held')
        expect(mainGromzoPanelState(true, loaded, run, starting), run).toBe('waiting_mxd')
        expect(mainGromzoPanelState(true, loaded, run, absent), run).toBe('waiting_mxd')
        expect(mainGromzoPanelState(true, loaded, run, runs), run).toBe(loaded ? 'running' : 'restart_waiting')
      }
    }
  })

  it('a "held" kept from an earlier run ends with mxd\'s own; without an answer it stays', () => {
    expect(mainGromzoPanelState(true, false, 'held', held)).toBe('held')
    expect(mainGromzoPanelState(true, false, 'held', runs)).toBe('restart_waiting')
    expect(mainGromzoPanelState(true, true, 'held', runs)).toBe('running')
    expect(mainGromzoPanelState(true, false, 'held', starting)).toBe('waiting_mxd')
    expect(mainGromzoPanelState(true, false, 'held', null)).toBe('held')
  })

  it('the failures, a wait in progress and an unreadable pane keep their places', () => {
    for (const mxd of [starting, absent, runs, held]) {
      for (const run of ['waiting_mxd', 'marketplace_failed', 'env_failed'] as const) {
        expect(mainGromzoPanelState(true, true, run, mxd)).toBe(run)
      }
      expect(mainGromzoPanelState(true, false, 'restart_failed', mxd)).toBe('restart_failed')
    }
    for (const mxd of [starting, absent, runs]) expect(mainGromzoPanelState(true, null, 'idle', mxd)).toBe('on_unknown')
  })

  it('switched off: what mxd says changes nothing', () => {
    for (const mxd of [starting, absent, runs, held]) {
      for (const loaded of [true, false, null]) {
        for (const run of ['idle', 'held', 'restarted', 'restart_failed', 'restart_waiting'] as const) {
          expect(mainGromzoPanelState(false, loaded, run, mxd)).toBe(mainGromzoPanelState(false, loaded, run))
        }
      }
    }
  })
})

describe('the panel strings', () => {
  it('every main-row key exists in HU and EN, with no dash characters', () => {
    const app = readFileSync(join(ROOT, 'web', 'app.js'), 'utf-8')
    const keys = [...new Set([...app.matchAll(/'(gromzo\.agents\.main\.[a-z_]+)'/g)].map((m) => m[1]))]
    expect(keys.length).toBeGreaterThanOrEqual(14)
    for (const lang of ['hu', 'en']) {
      const src = readFileSync(join(ROOT, 'web', 'lang', `${lang}.js`), 'utf-8')
      for (const k of keys) expect(src, `${lang} ${k}`).toMatch(new RegExp(`'${k.replace(/\./g, '\\.')}': '[^']+'`))
      for (const line of src.split('\n').filter((l) => l.includes("'gromzo.agents.main."))) expect(line).not.toMatch(/[\u2013\u2014]/)
    }
  })
})

describe('the doctor (verify-channels-health.sh (d))', () => {
  it('judges the argv against what the launchers load, not the raw list', () => {
    const sh = readFileSync(join(ROOT, 'scripts', 'verify-channels-health.sh'), 'utf-8')
    const src = sh.indexOf('. "$INSTALL_DIR/scripts/main-gromzo-launch.sh"')
    const filter = sh.indexOf('_gz_kept="$(main_gromzo_filter_ids "$_gz_raw_main" $CHANNEL_PLUGINS_EXTRA)"')
    const assign = sh.indexOf('CHANNEL_PLUGINS_EXTRA="$_gz_kept"')
    const compare = sh.indexOf('for _p in $CHANNEL_PLUGINS_EXTRA; do')
    expect(src).toBeGreaterThan(-1)
    expect(src).toBeLessThan(filter)
    expect(filter).toBeLessThan(assign)
    expect(assign).toBeLessThan(compare)
  })
})

describe('the isolated main config provisioner (agent-process.ts)', () => {
  it('enables only the extras the launchers load: the same gromzo filter', () => {
    const src = readFileSync(join(ROOT, 'src', 'web', 'agent-process.ts'), 'utf-8')
    const fn = src.slice(src.indexOf('export function readExtraChannelPluginIds(): string[] {'))
    const body = fn.slice(0, fn.indexOf('\n}\n'))
    // GROMZOEXTRASREADY1109: the reader goes through mainIsolatedExtraPluginIds, which still applies the SAME gromzo
    // filter first (and on a gromzo install also needs primary-ready: gromzo-extras-ready.test.ts)
    expect(body).toContain('return mainIsolatedExtraPluginIds(')
    const helper = src.slice(src.indexOf('export function mainIsolatedExtraPluginIds('))
    expect(helper.slice(0, helper.indexOf('\n}\n'))).toContain('filterMainGromzoIds(mainAgentId, raw')
    expect(src).toMatch(/provisionIsolatedConfigDir\(\s*mainAgentSharedConfigDir\(\),[\s\S]{0,200}readExtraChannelPluginIds\(\),/)
  })
})

describe('a half-updated tree: the launchers keep every other extra when the helper is missing (Dani 71308 (2))', () => {
  const block = (file: string, mainVar: string) => {
    const sh = readFileSync(join(ROOT, 'scripts', file), 'utf-8')
    const start = sh.indexOf('GROMZO_ENV=""\n# shellcheck source=scripts/main-gromzo-launch.sh\nif . "$INSTALL_DIR/scripts/main-gromzo-launch.sh"')
    expect(start, file).toBeGreaterThan(-1)
    const end = sh.indexOf('\nfi\n', start)
    return { text: sh.slice(start, end + 4), mainVar }
  }
  const run = (b: { text: string, mainVar: string }, installDir: string, extra: string) =>
    execFileSync('/bin/bash', ['-c', `set -u\n${b.mainVar}=marveen\nCHANNEL_PLUGINS_EXTRA="$1"\nINSTALL_DIR="$2"\n${b.text}\nprintf '%s|%s' "$CHANNEL_PLUGINS_EXTRA" "$GROMZO_ENV"`, 'x', extra, installDir], {
      encoding: 'utf-8', env: { ...process.env, MAIN_GROMZO_SOCK_PATH: join(dir, 'no.sock'), LC_ALL: 'en_US.UTF-8' },
    })

  for (const [file, mainVar] of [['channels.sh', 'MAIN_AGENT_ID'], ['channel-watchdog.sh', '_GZ_MAIN_ID']] as const) {
    it(`${file}: no helper -> Slack and the rest stay, only the gromzo id goes, no export`, () => {
      expect(run(block(file, mainVar), dir, `${SLACK} ${GZ} telegram@x`)).toBe(`${SLACK} telegram@x|`)
      expect(run(block(file, mainVar), dir, '')).toBe('|')
    })
    it(`${file}: with the helper -> the same filter as the twin`, () => {
      expect(run(block(file, mainVar), ROOT, `${SLACK} ${GZ}`)).toBe(`${SLACK}|`)
    })
  }
})
