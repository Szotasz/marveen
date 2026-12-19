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
})
