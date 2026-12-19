// USERSYSTEMDSEAM1208: proves the user-systemd-seam setup file does its job.
//   a) XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS point at the seam values,
//   b) the scratch runtime dir exists and is private (0700),
//   c) a child process (a shell, a script under test) inherits it,
//   d) the real systemctl cannot connect to any user manager through it.
//
// It must NOT import './setup/user-systemd-seam.js': importing that module runs
// its body, which installs the seam, so every check below would pass even with
// the file dropped from vitest.config.ts setupFiles (measured: 5/5 green with
// the seam removed while this file imported it). Same trap as in
// embed-endpoint-seam.test.ts. The expected values are restated here instead.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DEAD_SESSION_BUS = 'unix:path=/nonexistent-marveen-test'
function userSystemdSeamDir(): string {
  const slot = (process.env.VITEST_POOL_ID || String(process.pid)).replace(/[^A-Za-z0-9_-]/g, '_')
  // The tmpdir seam moves TMPDIR after the XDG seam is set up; the XDG dir lives under the real one.
  return join(process.env.MARVEEN_SEAM_REAL_TMPDIR ?? tmpdir(), 'marveen-run-seam', `w${slot}`)
}

// Computed at module level: systemctl may simply not exist (macOS, a slim CI
// image), and then the connect test has nothing to prove.
const hasSystemctl = spawnSync('systemctl', ['--version'], { encoding: 'utf-8' }).status === 0

describe.skipIf(process.env.MARVEEN_TEST_REAL_USER_SYSTEMD === '1')('user-systemd-seam (USERSYSTEMDSEAM1208)', () => {
  it('XDG_RUNTIME_DIR points at the per-slot seam dir', () => {
    expect(process.env.XDG_RUNTIME_DIR).toBe(userSystemdSeamDir())
  })

  it('DBUS_SESSION_BUS_ADDRESS points at the dead socket', () => {
    expect(process.env.DBUS_SESSION_BUS_ADDRESS).toBe(DEAD_SESSION_BUS)
  })

  it('the seam dir exists, is a directory, and is mode 0700', () => {
    // Stat what the env points at, not the expected path: the slot dir survives
    // from earlier runs, so stat-ing it alone passes with the seam removed.
    const dir = process.env.XDG_RUNTIME_DIR ?? ''
    expect(dir).toBe(userSystemdSeamDir())
    expect(statSync(dir).isDirectory()).toBe(true)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  it('a child process inherits the seam', () => {
    const r = spawnSync('sh', ['-c', 'printf %s "$XDG_RUNTIME_DIR"'], { encoding: 'utf-8' })
    expect(r.status).toBe(0)
    expect(r.stdout).toBe(userSystemdSeamDir())
  })

  it.skipIf(!hasSystemctl)('systemctl --user cannot connect under the seam', () => {
    // A READ-ONLY verb on purpose: if the seam were broken this must not change
    // anything on the live manager. On a systemd-booted host the seam forces a
    // "Failed to connect" error; in a non-systemd container (no
    // /run/systemd/system) is-system-running exits non-zero with "offline".
    const r = spawnSync('systemctl', ['--user', 'is-system-running'], { encoding: 'utf-8' })
    expect(r.status).not.toBe(0)
    expect(`${r.stdout}${r.stderr}`).toMatch(/Failed to connect|offline/)
  })
})
