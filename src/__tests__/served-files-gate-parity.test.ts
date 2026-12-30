// WEBASSETWRITE1203 (Samu 89272/1): the dashboard serves web/ by NAME (static.ts and the page routes join(webDir, '<name>')),
// not by a pattern, so the gate's list of served files is a second copy of those names. This test reads the names from
// the route sources and compares them with the gate's sub-agent entries, so a file served tomorrow cannot stay outside
// the gate unnoticed. The store/ images are compared the same way (join(PROJECT_ROOT, 'store', `<name>${ext}`)).
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
// @ts-expect-error -- plain .mjs hook script, no types
import { SUBAGENT_PROTECTED_INSTALL_PATHS } from '../../scripts/hooks/db-write-gate.mjs'

const ROUTES = join(__dirname, '..', 'web', 'routes')
const sources = readdirSync(ROUTES).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(join(ROUTES, f), 'utf8'))
const gateRels = (SUBAGENT_PROTECTED_INSTALL_PATHS as Array<{ rel?: string }>).map((t) => t.rel).filter((r): r is string => !!r)

describe('the served files and the gate list are the same set (WEBASSETWRITE1203)', () => {
  it('every web/ name a route serves is a gate entry, and every web/ gate entry is served', () => {
    const served = new Set<string>()
    for (const src of sources) for (const m of src.matchAll(/join\(webDir,\s*'([^']+)'/g)) served.add(m[1])
    // positive control: the reader sees the routes it must see
    expect([...served]).toEqual(expect.arrayContaining(['index.html', 'app.js', 'style.css', 'lang', 'avatars', 'icons', 'colleague.html', 'operator.js']))
    const gated = new Set(gateRels.filter((r) => r.startsWith('web/')).map((r) => r.slice('web/'.length)))
    expect([...served].sort()).toEqual([...gated].sort())
  })

  it('every URL prefix static.ts serves a directory under is a gate DIRECTORY entry (lang, avatars, icons, vendor)', () => {
    const staticSrc = readFileSync(join(ROUTES, 'static.ts'), 'utf8')
    const prefixes = [...staticSrc.matchAll(/path\.startsWith\('\/([a-z0-9-]+)\/'\)/g)].map((m) => m[1]).sort()
    expect(prefixes).toEqual(['avatars', 'icons', 'lang', 'vendor'])
    const dirEntries = (SUBAGENT_PROTECTED_INSTALL_PATHS as Array<{ rel?: string; dir?: boolean }>)
      .filter((t) => t.rel?.startsWith('web/') && t.dir).map((t) => t.rel!.slice('web/'.length)).sort()
    expect(dirEntries).toEqual(prefixes)
  })

  it('every store/ image a route serves is a gate entry, with each of its extensions', () => {
    const bases = new Set<string>()
    for (const src of sources) for (const m of src.matchAll(/join\(PROJECT_ROOT,\s*'store',\s*`([a-z0-9-]+)\$\{ext\}`\)/g)) bases.add(m[1])
    expect([...bases].sort()).toEqual(['marveen-avatar', 'owner-avatar'])
    for (const b of bases) for (const e of ['.png', '.jpg', '.jpeg', '.webp']) expect(gateRels, `${b}${e}`).toContain(`store/${b}${e}`)
  })
})
