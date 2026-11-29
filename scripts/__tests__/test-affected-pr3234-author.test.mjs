import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { generateScriptMap, selectScriptTests } from '../test-affected.mjs'

const roots = []
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })))
function selection(files, changed) {
  const root = mkdtempSync(join(tmpdir(), 'affected-pr3234-'))
  roots.push(root)
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), source)
  }
  return selectScriptTests(generateScriptMap(root, Object.keys(files).filter(p => p.endsWith('.test.ts'))), changed)
}

describe('PR3234 measured false-green dependency shapes', () => {
  for (const statement of ['import helper', 'from helper import value']) {
    it(`includes a spawned Python hook using ${statement}`, () => {
      const files = {
        'src/hook.test.ts': "run('scripts/hooks/guard.py')",
        'src/other.test.ts': "run('scripts/other.py')",
        // An additional direct consumer prevents the unmapped fallback masking the bug.
        'src/direct.test.ts': "run('scripts/hooks/helper.py')",
        'scripts/hooks/guard.py': statement,
        'scripts/hooks/helper.py': 'value = 1',
        'scripts/other.py': 'print(1)',
      }
      expect(selection(files, ['scripts/hooks/helper.py'])).toEqual(['src/direct.test.ts', 'src/hook.test.ts'])
    })
  }

  it('follows spawned TypeScript imports of src modules with .js specifiers', () => {
    const files = {
      'src/upload.test.ts': "run('scripts/upload.ts')",
      'src/other.test.ts': "run('scripts/other.ts')",
      'scripts/upload.ts': "import { read } from '../src/files.js'; read()",
      'scripts/other.ts': 'export {}',
      'src/files.ts': 'export function read() {}',
    }
    expect(selection(files, ['src/files.ts'])).toEqual(['src/upload.test.ts'])
    expect(selection(files, ['src/unrelated.ts'])).toEqual([])
  })

  it('follows a src dependency transitively back through its spawned script', () => {
    const files = {
      'src/upload.test.ts': "run('scripts/upload.ts')",
      'scripts/upload.ts': "import '../src/files.js'",
      'src/files.ts': "export { read } from './reader.js'",
      'src/reader.ts': 'export function read() {}',
    }
    expect(selection(files, ['src/reader.ts'])).toEqual(['src/upload.test.ts'])
  })
})
