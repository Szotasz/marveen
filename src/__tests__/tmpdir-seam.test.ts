import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import setup from './setup/tmpdir-run-dir.js'

describe.skipIf(process.env.MARVEEN_TEST_REAL_TMPDIR === '1')('tmpdir seam', () => {
  it('points tmpdir() and child processes at the per-slot scratch dir', () => {
    expect(tmpdir()).toMatch(/\/ms-[A-Za-z0-9]{6}\/t[A-Za-z0-9_-]+$/)
    const child = execFileSync('python3', ['-I', '-c', 'import tempfile; print(tempfile.gettempdir())']).toString().trim()
    expect(child).toBe(tmpdir())
  })

  // Both calls happen under one VITEST_POOL_ID, like the first worker of two parallel runs.
  it('gives two runs different directories, and each teardown removes only its own', () => {
    const saved = process.env.MARVEEN_SEAM_RUN_DIR
    const endA = setup()!
    const a = process.env.MARVEEN_SEAM_RUN_DIR!
    const endB = setup()!
    const b = process.env.MARVEEN_SEAM_RUN_DIR!
    process.env.MARVEEN_SEAM_RUN_DIR = saved
    expect(a).not.toBe(b)
    endA()
    expect([existsSync(a), existsSync(b)]).toEqual([false, true])
    endB()
    expect(existsSync(b)).toBe(false)
  })
})
