// CUSTOMTHEMERACE1204: the optional dashboard theme is off unless the install .env sets
// DASHBOARD_CUSTOM_THEME=1. config.ts reads .env at import (env.ts pins its directory through the
// CLAUDECLAW_ENV_DIR test seam), so each case re-imports config after pointing the seam at a temp .env.
import { describe, it, expect, afterAll, vi } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const savedDir = process.env.CLAUDECLAW_ENV_DIR

async function flagWith(envContent: string | null): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), 'custom-theme-flag-'))
  if (envContent !== null) writeFileSync(join(dir, '.env'), envContent)
  process.env.CLAUDECLAW_ENV_DIR = dir
  vi.resetModules()
  return (await import('../config.js')).DASHBOARD_CUSTOM_THEME
}

describe('DASHBOARD_CUSTOM_THEME', () => {
  afterAll(() => {
    if (savedDir === undefined) delete process.env.CLAUDECLAW_ENV_DIR
    else process.env.CLAUDECLAW_ENV_DIR = savedDir
    vi.resetModules()
  })

  it('is off with no .env, and with a .env that does not set it', async () => {
    expect(await flagWith(null)).toBe(false)
    expect(await flagWith('OWNER_NAME=x\n')).toBe(false)
  })

  it('is on only for exactly 1', async () => {
    expect(await flagWith('DASHBOARD_CUSTOM_THEME=1\n')).toBe(true)
    for (const v of ['0', 'true', 'yes', '']) expect(await flagWith(`DASHBOARD_CUSTOM_THEME=${v}\n`)).toBe(false)
  })
})
