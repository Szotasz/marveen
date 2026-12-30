import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateScriptMap, selectScriptTests } from '../test-affected.mjs'

const roots = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'affected-contract-'))
  roots.push(root)
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), source)
  }
  return root
}

describe('generated script dependency selection contract', () => {
  it('maps literal paths, split joins and dynamic directory discovery without dropping any referencing test', () => {
    const files = {
      'scripts/alpha.py': 'print(1)',
      'scripts/beta.sh': 'exit 0',
      'scripts/__tests__/nested.test.py': 'pass',
      'src/a.test.ts': "spawnSync('python3', ['scripts/alpha.py'])",
      'src/b.test.ts': "const script = join(ROOT, 'scripts', 'beta.sh'); spawnSync('bash', [script])",
      'src/c.test.ts': "const DIR = join(ROOT, 'scripts', '__tests__'); readdirSync(DIR).map(name => spawnSync('python3', [join(DIR,name)]))",
      'src/d.test.ts': "const path = `scripts/${name}.py`; spawnSync('python3', [path])",
      'src/plain.test.ts': "expect(1).toBe(1)",
    }
    const root = fixture(files)
    const tests = Object.keys(files).filter(path => path.endsWith('.test.ts'))
    const map = generateScriptMap(root, tests)
    expect(selectScriptTests(map, ['scripts/alpha.py'])).toContain('src/a.test.ts')
    expect(selectScriptTests(map, ['scripts/beta.sh'])).toContain('src/b.test.ts')
    expect(selectScriptTests(map, ['scripts/__tests__/new.test.py'])).toContain('src/c.test.ts')
    expect(selectScriptTests(map, ['scripts/alpha.py'])).toContain('src/d.test.ts')
    expect(selectScriptTests(map, ['src/unrelated.ts'])).toEqual([])
    expect(selectScriptTests(map, ['scripts/alpha.py'])).not.toContain('src/plain.test.ts')
    // Independent census: every path-referencing fixture must remain reachable for some script edit.
    const reachable = new Set(selectScriptTests(map, Object.keys(files).filter(path => path.startsWith('scripts/'))))
    expect(tests.filter(path => path !== 'src/plain.test.ts').filter(path => !reachable.has(path))).toEqual([])
  })

  it('matches exact path boundaries, including deleted scripts absent from disk', () => {
    const root = fixture({ 'src/a.test.ts': "readFileSync('scripts/old.py')" })
    const map = generateScriptMap(root, ['src/a.test.ts'])
    expect(selectScriptTests(map, ['scripts/old.py'])).toContain('src/a.test.ts')
    expect(selectScriptTests(map, ['scripts/old.py.backup'])).not.toContain('src/a.test.ts')
  })
})
