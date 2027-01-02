// MCPCATALOGPINS0102: every catalog entry that npx or uvx fetches names one exact version, and its note says that this
// version was looked at. Unpinned, the package moves silently at the next start: nobody has seen the release that runs.
// How a pin moves: docs/mcp-catalog-versions.md.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

interface Entry { id: string; command?: string; args?: string[]; verifiedAt?: string | null; verifiedNote?: string | null }

const catalog = JSON.parse(readFileSync(join(__dirname, '..', '..', 'mcp-catalog.json'), 'utf-8')) as Entry[]
const fetched = catalog.filter((e) => e.command === 'npx' || e.command === 'uvx')

const NPM = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/
const PYPI = /^[a-z0-9][\w.-]*@(\d+(?:\.\d+)+)$/ // the form the uv docs give for one exact version

/** The exact version an entry starts, or null when it names a range, a tag or nothing. */
function pinnedVersion(e: Entry): string | null {
  const args = e.args ?? []
  // The launcher's first word is the package. An option we do not know (--package, --from) would hide another one.
  const spec = e.command === 'npx' && args[0] === '-y' ? args[1] : args[0]
  return (e.command === 'npx' ? NPM : PYPI).exec(spec ?? '')?.[1] ?? null
}

describe('mcp-catalog.json: packages fetched at start are pinned', () => {
  it('the catalog has such entries (the checks below are not empty)', () => {
    expect(fetched.length).toBeGreaterThan(0)
  })

  it.each(fetched.map((e) => [e.id, e] as const))('%s names one exact version', (_id, e) => {
    expect(pinnedVersion(e), JSON.stringify(e.args)).not.toBeNull()
  })

  it.each(fetched.map((e) => [e.id, e] as const))('%s: the note says this version was pinned, with a date', (_id, e) => {
    expect(e.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    // A note names other versions too (an older pin, a newer release that was passed over): only the last "pinned" counts.
    const stated = [...(e.verifiedNote ?? '').matchAll(/verzi[oó] (\S+)-r[ae] r[oö]gz[ií]tve/g)].map((m) => m[1])
    expect(stated.at(-1)).toBe(pinnedVersion(e) ?? 'an exact version')
  })

  it.each([
    ['npx', ['-y', 'pkg']], ['npx', ['-y', '@a/pkg']], ['npx', ['-y', '@a/pkg@latest']], ['npx', ['-y', 'pkg@^1.2.3']],
    ['npx', ['-y', 'pkg@~1.2.3']], ['npx', ['-y', 'pkg@1.2']], ['npx', ['-y', 'pkg@1.x']], ['npx', ['-y', 'github:a/b']],
    ['npx', ['-y', '--package=other', 'pkg@1.2.3']], ['npx', ['-y']],
    ['uvx', ['pkg']], ['uvx', ['pkg>=1.2']], ['uvx', ['pkg==1.*']], ['uvx', ['pkg@latest']], ['uvx', ['--from', 'pkg==1.2.3', 'pkg']],
  ])('not a pin: %s %j', (command, args) => {
    expect(pinnedVersion({ id: 'x', command, args })).toBeNull()
  })

  it.each([
    ['npx', ['-y', 'pkg@1.2.3', 'https://example.com/mcp']], ['npx', ['-y', '@a/pkg@2025.11.25', '/']], ['npx', ['-y', 'pkg@1.2.3-beta.1']],
    ['uvx', ['pkg@1.2.3']],
  ])('a pin: %s %j', (command, args) => {
    expect(pinnedVersion({ id: 'x', command, args })).not.toBeNull()
  })
})
