// GROMZOBOOTWAIT1224: after a machine boot the main session waits for mxd's agent socket, and only then.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(__dirname, '..', '..')
const HELPER = join(ROOT, 'scripts', 'main-gromzo-launch.sh')
const GZ = 'gromzo-channel@gromzo-local'
const SLACK = 'slack-channel@marveen-marketplace'

let dir: string
let sock: string
let bin: string
let uptime: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gz-boot-'))
  sock = join(dir, 'agent.sock')
  bin = join(dir, 'marveen-mxd')
  uptime = join(dir, 'uptime')
  writeFileSync(bin, '')
  writeFileSync(uptime, '12.34 40.00\n')
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

// `sleep` is a shell function: it counts the waits and, at the given one, makes the socket path usable.
function run(opts: { ids?: string[], main?: string, upAt?: number, env?: Record<string, string> } = {}) {
  const { ids = [SLACK, GZ], main = 'marveen', upAt = 0, env = {} } = opts
  const script = `set -u
. "$1"; shift
N=0
sleep() { N=$((N + 1)); [ "$N" -ne ${upAt} ] || : > "$MAIN_GROMZO_SOCK_PATH"; }
main_gromzo_boot_wait "$@"
printf '%s|%s|%s' "$?" "$N" "$(main_gromzo_filter_ids "$@")"`
  const r = spawnSync('/bin/bash', ['-c', script, 'x', HELPER, main, ...ids], {
    encoding: 'utf-8',
    env: { ...process.env, MAIN_GROMZO_SOCK_PATH: sock, MAIN_GROMZO_MXD_BIN: bin, MAIN_GROMZO_UPTIME_FILE: uptime, ...env },
  })
  const [rc, waits, kept] = r.stdout.split('|')
  return { rc, waits: Number(waits), kept, err: r.stderr }
}

describe('main_gromzo_boot_wait', () => {
  it('the socket comes up 3 s later: the wait ends there and Gromzo stays in the launch', () => {
    const r = run({ upAt: 3 })
    expect(r).toMatchObject({ rc: '0', waits: 3, kept: `${SLACK} ${GZ}` })
    expect(r.err).toContain('came up after 3 s')
  })

  it('the socket never comes: at most 20 s, then the launch goes on without Gromzo', () => {
    const r = run()
    expect(r).toMatchObject({ rc: '0', waits: 20, kept: SLACK })
    expect(r.err).toContain('still not usable after 20 s')
  })

  it('no wait when the socket is already usable', () => {
    writeFileSync(sock, '')
    expect(run()).toMatchObject({ rc: '0', waits: 0, kept: `${SLACK} ${GZ}` })
  })

  it('no wait without the gromzo id, or with a main id mxd refuses', () => {
    expect(run({ ids: [SLACK] }).waits).toBe(0)
    expect(run({ ids: [] }).waits).toBe(0)
    expect(run({ main: 'Bad Name' }).waits).toBe(0)
  })

  it('no wait when mxd is not installed', () => {
    expect(run({ env: { MAIN_GROMZO_MXD_BIN: join(dir, 'none') } }).waits).toBe(0)
  })

  it('no wait on a later restart, or when the uptime cannot be read', () => {
    writeFileSync(uptime, '300.00 1.00\n')
    expect(run().waits).toBe(0)
    writeFileSync(uptime, 'x\n')
    expect(run().waits).toBe(0)
    expect(run({ env: { MAIN_GROMZO_UPTIME_FILE: join(dir, 'none') } })).toMatchObject({ rc: '0', waits: 0 })
  })

  it('channels.sh waits before it filters the ids', () => {
    const sh = readFileSync(join(ROOT, 'scripts', 'channels.sh'), 'utf-8')
    const wait = sh.indexOf('main_gromzo_boot_wait "$MAIN_AGENT_ID" $CHANNEL_PLUGINS_EXTRA')
    expect(wait).toBeGreaterThan(-1)
    expect(wait).toBeLessThan(sh.indexOf('main_gromzo_filter_ids "$MAIN_AGENT_ID"'))
  })
})
