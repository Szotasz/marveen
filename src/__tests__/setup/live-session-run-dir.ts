// GLOBAL SETUP half of live-session-seam.ts: one scratch directory per RUN, with the tmux servers' home of every
// worker and the stand-ins of tmux and launchctl. Made before the first worker starts, removed after the last one.
//
// In /tmp, not in tmpdir(): tmux puts its socket at <TMUX_TMPDIR>/tmux-<uid>/<name>, and a Unix socket path is
// capped (104 bytes on macOS), which the macOS TMPDIR plus a slot name comes close to.
//
// What was real before the seam is recorded once (??=): a nested vitest run inherits the seam's own values.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findReal, liveSocketDirs, standIn } from './live-session-guard.js'

export default function setup(): (() => void) | undefined {
  if (process.env.MARVEEN_TEST_REAL_TMUX === '1') return undefined
  process.env.MARVEEN_SEAM_LIVE_TMUX_DIRS ??= liveSocketDirs(process.env.TMUX_TMPDIR, process.env.TMUX).join(':')
  process.env.MARVEEN_SEAM_REAL_TMUX ??= findReal('tmux') ?? ''
  process.env.MARVEEN_SEAM_REAL_LAUNCHCTL ??= findReal('launchctl') ?? ''
  const run = (process.env.MARVEEN_SEAM_TMUX_RUN_DIR = mkdtempSync('/tmp/mt-'))
  for (const name of ['tmux', 'launchctl'] as const) {
    const dir = join(run, `bin-${name}`)
    mkdirSync(dir)
    writeFileSync(join(dir, name), standIn(name))
    chmodSync(join(dir, name), 0o755)
  }
  return () => rmSync(run, { recursive: true, force: true })
}
