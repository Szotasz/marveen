// GLOBAL SUITE SEAM: every worker gets its own scratch TMPDIR, emptied before each test file.
//
// Measured 2026-12-15 on a developer machine that ran the suite for weeks: /tmp held 110k
// leftover mkdtemp entries (overrides-only-parity-* 22k from one test file, provenance-gate
// prov-inst-* 7k, plus ~50 more files). Each file that calls mkdtempSync(join(tmpdir(), ...))
// without a teardown leaves one directory per call, per run, forever. Fixing the ~50 files
// one by one leaves the next new test free to leak again; a setup file covers every worker
// (and every subprocess it spawns: python tempfile and mktemp honour TMPDIR) without anyone
// having to remember it.
//
// Bounded per pool slot, NOT per file and NOT an exit hook: same reasoning as
// user-systemd-seam.ts (an exit hook does not fire in vitest's per-file isolated workers).
// Setup files re-run before every test file, so each file starts with an empty dir and at
// most one file's leftovers per slot survive a run (the next run clears them).
//
// Known limit: a test that hard-codes '/tmp' (not tmpdir()) is not covered. The two real-tmux
// tests do so on purpose (Unix socket path limit) and remove their dirs themselves.
// MARVEEN_TEST_REAL_TMPDIR=1 installs nothing.
import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (process.env.MARVEEN_TEST_REAL_TMPDIR !== '1') {
  // The real tmpdir is pinned once per process: a reused worker already carries the
  // seam's TMPDIR on the second file, and nesting under it would grow the path.
  const real = (process.env.MARVEEN_SEAM_REAL_TMPDIR ??= tmpdir())
  const slot = (process.env.VITEST_POOL_ID || String(process.pid)).replace(/[^A-Za-z0-9_-]/g, '_')
  const dir = join(real, 'marveen-run-seam', `t${slot}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  process.env.TMPDIR = dir
}
