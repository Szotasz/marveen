// GLOBAL SUITE SEAM: no test may reach the operator's live systemd user manager.
//
// USERSYSTEMDSEAM1208 (2026-12-08). Measured on a full suite run: two test files
// execute the REAL shell functions repair_morning_timer and migrate_channels_restart
// (sliced out of update.sh) through `bash probe.sh`, and those functions run
// `systemctl --user daemon-reload` with no stub on PATH. update-unit-maintenance-
// order.test.ts sent 4 and channels-unit-restart-policy.test.ts sent 3, so every
// full suite run delivered 7 real daemon-reloads to the developer's live user
// manager, and stayed green while doing it. A daemon-reload resets the state of
// running .path units, so a trigger file written during one can be lost: the cost
// lands on whatever the developer's own units were waiting for, not in the test
// output.
//
// Both files now put a recording systemctl stub first on PATH, which is the layer
// that ASSERTS the calls. Why a seam on top of those per-file stubs: a stub
// protects only the file that has it. The next test that executes real update.sh
// or installer code, or a copy of one of these files with the stub dropped while
// being adapted, reaches the live manager again, and nothing in the output says
// so. A setup file runs in every worker before any test module is imported, so
// nobody has to remember it per file. It mirrors what
// scripts/__tests__/sync-hooks-provider-gate.test.sh,
// scripts/__tests__/install-slack-progress-hook.test.sh and
// scripts/__tests__/retire-progress-watchdog.test.sh already do per file.
//
// How it works: `systemctl --user` and `systemd-run --user` find the manager
// through $XDG_RUNTIME_DIR/systemd/private and through the session bus
// ($DBUS_SESSION_BUS_ADDRESS, else $XDG_RUNTIME_DIR/bus). Pointing both at
// nothing makes every such call fail with "Failed to connect" instead of acting,
// which is the same branch the code takes on a host with no user manager at all
// (macOS, a container, most CI).
//
// The variables are OVERRIDDEN, not respected when already set -- the opposite
// of the default-ssh-dir-seam policy, on purpose. On a developer machine
// XDG_RUNTIME_DIR is always set, so respecting it would make this seam a no-op
// exactly where it is needed.
//
// Known limit: a caller that hard-codes XDG_RUNTIME_DIR=/run/user/<uid> itself is
// not covered. scripts/support-dispatch.sh does, for a read-only list-units.
//
// Known cost: the LIVE section of scripts/__tests__/heavy-job-gate.test.py (real
// transient scopes) reports SKIP under vitest, as it already does on any host
// without a user manager. MARVEEN_TEST_REAL_USER_SYSTEMD=1 installs nothing, for
// a deliberate live measurement.
//
// This file imports nothing from src/ on purpose: it runs in every worker BEFORE
// any test module is imported, so importing e.g. src/config.ts here would read
// .env at setup time and pin config state for the whole worker.
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

/** A session bus address that resolves to nothing. */
export const DEAD_SESSION_BUS = 'unix:path=/nonexistent-marveen-test'

/** The per-pool-slot scratch dir this seam points XDG_RUNTIME_DIR at, in this run's own directory (tmpdir-run-dir.ts). */
export function userSystemdSeamDir(): string {
  const slot = (process.env.VITEST_POOL_ID || String(process.pid)).replace(/[^A-Za-z0-9_-]/g, '_')
  return join(process.env.MARVEEN_SEAM_RUN_DIR!, `w${slot}`)
}

if (process.env.MARVEEN_TEST_REAL_USER_SYSTEMD !== '1') {
  // Bounded per pool slot, NOT mkdtemp: same reasoning as default-ssh-dir-seam.ts
  // (an exit hook does not fire in vitest's per-file isolated workers, so a fresh
  // mkdtemp per worker would pile up one directory per test FILE).
  const dir = userSystemdSeamDir()
  // Cleared on entry, like the ssh seam: setup files re-run before every test
  // file, so this hands the next file a clean runtime dir.
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // A real user runtime dir is private (0700), and code under test relies on
  // that: src/web/ssh-tmux.ts puts its ControlMaster sockets under
  // $XDG_RUNTIME_DIR for exactly that reason. mkdir's mode is masked by umask,
  // so set it explicitly.
  chmodSync(dir, 0o700)
  process.env.XDG_RUNTIME_DIR = dir
  process.env.DBUS_SESSION_BUS_ADDRESS = DEAD_SESSION_BUS
}
