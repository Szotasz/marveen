import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'

describe('tmpdir seam', () => {
  it('points tmpdir() and child processes at the per-slot scratch dir', () => {
    expect(tmpdir()).toMatch(/\/marveen-run-seam\/t[A-Za-z0-9_-]+$/)
    const child = execFileSync('python3', ['-I', '-c', 'import tempfile; print(tempfile.gettempdir())']).toString().trim()
    expect(child).toBe(tmpdir())
  })
})
