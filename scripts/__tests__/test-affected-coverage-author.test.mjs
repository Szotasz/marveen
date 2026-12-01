// The census is intentionally independent of the selector's path extractor.
// It over-approximates references; extra inner-loop tests are preferable to omissions.
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateScriptMap, selectScriptTests } from '../test-affected.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const referencesScripts = /scripts[/\\]|['"`]scripts['"`]/

function filesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name)
    return entry.isDirectory() ? filesUnder(path) : entry.isFile() ? [relative(ROOT, path).replaceAll('\\', '/')] : []
  })
}

describe('repository-wide script dependency coverage', () => {
  it('keeps EVERY independently discovered path-referencing Vitest file reachable, including the dynamic shell suite runner', () => {
    const listed = spawnSync(process.execPath, [join(ROOT, 'node_modules/vitest/vitest.mjs'), 'list', '--filesOnly', '--json'], {
      cwd: ROOT, encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
    })
    expect(listed.error).toBeUndefined()
    expect(listed.status, listed.stderr).toBe(0)
    const records = JSON.parse(listed.stdout)
    expect(Array.isArray(records)).toBe(true)
    const candidates = records.map(record => {
      expect(typeof record.file).toBe('string')
      return relative(ROOT, record.file).replaceAll('\\', '/')
    })
    const census = candidates.filter(path => referencesScripts.test(readFileSync(join(ROOT, path), 'utf8')))
    const knownControl = 'src/__tests__/script-tests-runner.test.ts'
    expect(census).toContain(knownControl)
    expect(census.length).toBeGreaterThan(1)
    const changes = new Set([...filesUnder(join(ROOT, 'scripts')), 'scripts/__tests__/new-discovered.test.py', 'scripts/new-unresolved.sh'])
    for (const path of census) {
      for (const match of readFileSync(join(ROOT, path), 'utf8').matchAll(/scripts\/[\w./-]+/g)) changes.add(match[0])
    }
    function assertCoverage(map) {
      const reachable = new Set(selectScriptTests(map, [...changes]))
      expect(census.filter(path => !reachable.has(path)), 'unmapped script-referencing Vitest files').toEqual([])
    }
    assertCoverage(generateScriptMap(ROOT, candidates))
    // Sensitivity: a generator that silently omits one real file MUST fail this same invariant.
    expect(() => assertCoverage(generateScriptMap(ROOT, candidates.filter(path => path !== knownControl)))).toThrow()
  }, 90_000)
})
