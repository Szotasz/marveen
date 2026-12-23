// GLOBAL SETUP half of tmpdir-seam.ts: one scratch directory per RUN, made before the first worker
// starts and removed after the last one; the per-worker slots live below it. A fixed name would be
// shared by two runs at the same time (VITEST_POOL_ID starts at 1 in each), and each would empty
// the directory the other one is working in. The name is short on purpose: a Unix socket path under
// TMPDIR has a length limit.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export default function setup(): (() => void) | undefined {
  if (process.env.MARVEEN_TEST_REAL_TMPDIR === '1') return
  // A nested vitest run inherits this, so its directory does not land inside the outer one.
  const real = (process.env.MARVEEN_SEAM_REAL_TMPDIR ??= tmpdir())
  const run = (process.env.MARVEEN_SEAM_RUN_DIR = mkdtempSync(join(real, 'ms-')))
  return () => rmSync(run, { recursive: true, force: true })
}
