// GDRIVEMCPPIN1219 (Marveen 105403): the google-drive MCP installs at one exact version. Unpinned, npx moved it
// silently (2.10.0 on 2026-09-19, 2.16.0 on 2026-12-17), and the calendar/sharing gate classifies that package's tools
// by a table made for one version. A bump is its own PR: the pin here, the tool fixture regenerated, the gate table
// followed, a security review.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const catalog = JSON.parse(readFileSync(join(__dirname, '..', '..', 'mcp-catalog.json'), 'utf-8')) as Array<{ id: string; command: string; args: string[] }>

describe('the google-drive catalog entry', () => {
  const entry = catalog.find((e) => e.id === 'google-drive')
  it('exists and runs through npx', () => {
    expect(entry?.command).toBe('npx')
  })
  it('names the package at an exact version, not a range, a tag or nothing', () => {
    const pkg = entry!.args.filter((a) => a.startsWith('@piotr-agier/google-drive-mcp'))
    expect(pkg).toEqual(['@piotr-agier/google-drive-mcp@2.16.0'])
  })
  // GSHAREDFOLDERGATE1219: the gate's GDRIVE_TOOLS table is checked against this fixture, so the catalog pins the
  // version the fixture was made from; a bump that misses the fixture (and so the table) fails here
  it('is the package and version the gate\'s tool fixture was made from', () => {
    const fixture = JSON.parse(readFileSync(join(__dirname, '..', '..', 'scripts', '__tests__', 'fixtures', 'google-drive-mcp-tools.json'), 'utf-8')) as { package: string; version: string }
    expect(entry!.args).toContain(`${fixture.package}@${fixture.version}`)
  })
})
