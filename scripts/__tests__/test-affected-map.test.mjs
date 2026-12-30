import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateScriptMap, selectScriptTests, selectScriptTestsWithReasons } from '../test-affected.mjs'

const roots = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture(files, { executable = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'affected-map-'))
  roots.push(root)
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true })
    writeFileSync(join(root, file), source)
  }
  for (const file of executable) chmodSync(join(root, file), 0o755)
  return root
}

const testCandidates = (files) => Object.keys(files).filter((file) => /\.test\.(?:ts|mjs|js)$/.test(file))
const mapOf = (files, options) => generateScriptMap(fixture(files, options), testCandidates(files))
const select = (files, changed, options) => selectScriptTests(mapOf(files, options), changed)
const reasons = (files, changed) => selectScriptTestsWithReasons(mapOf(files), changed)
const refsOf = (map, test) => map.tests.find((entry) => entry.test === test).refs

const REFERENCE_SYNTAX = {
  'static direct string': "spawnSync('bash', ['scripts/deploy.sh'])",
  'new URL relative string': "const script = new URL('../../scripts/tool.py', import.meta.url)",
  'relative path strings': "execFileSync('bash', ['./scripts/run.sh', '../scripts/lib/other.sh'])",
  'joined segments': "const script = join(ROOT, 'scripts', 'beta.sh'); spawnSync('bash', [script])",
  'joined segments across lines': "const script = path.resolve(\n  ROOT,\n  'scripts',\n  'suites',\n  'shell',\n  'x.sh',\n)",
  'string concatenation': "const script = 'scripts' + '/concat.mjs'",
  'template file path': 'const path = `scripts/${name}.py`; spawnSync(\'python3\', [path])',
  'template directory': 'run(`${ROOT}/scripts/${directory}/${file}`)',
  'glob string': "const suites = globSync('scripts/**/*.sh')",
  'dynamic directory enumeration': "const DIR = join(ROOT, 'scripts', '__tests__'); readdirSync(DIR).map(name => spawnSync('python3', [join(DIR, name)]))",
  'directory with trailing slash': "const files = readdirSync('scripts/')",
}

describe('generated script path map', () => {
  it.each(Object.entries(REFERENCE_SYNTAX))('resolves the %s syntax from current test source', (name, source) => {
    const map = mapOf({ 'src/syntax.test.ts': source })
    const refs = refsOf(map, 'src/syntax.test.ts')
    expect(refs.length, name).toBeGreaterThan(0)
    expect(refs.some((ref) => ref.unresolved), `only a conservative reference for: ${name}`).toBe(false)
    // Every syntax reaches the test through at least one independently written change.
    const reachable = [
      'scripts/deploy.sh', 'scripts/tool.py', 'scripts/run.sh', 'scripts/lib/other.sh', 'scripts/beta.sh',
      'scripts/suites/shell/x.sh', 'scripts/concat.mjs', 'scripts/anything.py', 'scripts/deep/thing.sh',
      'scripts/__tests__/suite.py',
    ]
    expect(selectScriptTests(map, reachable), name).toContain('src/syntax.test.ts')
  })

  it('keeps exact dependencies precise', () => {
    const map = mapOf({
      'src/a.test.ts': "spawnSync('python3', ['scripts/alpha.py'])",
      'src/joined.test.ts': "spawnSync('bash', [join(ROOT, 'scripts', 'beta.sh')])",
      'src/template.test.ts': 'spawnSync(\'python3\', [`scripts/${name}.py`])',
      'src/plain.test.ts': 'expect(1).toBe(1)',
    })
    expect(selectScriptTests(map, ['scripts/alpha.py'])).toEqual(['src/a.test.ts', 'src/template.test.ts'])
    // A template keeps its static prefix and suffix; an exact path matches itself only.
    expect(selectScriptTests(map, ['scripts/deep/alpha.py'])).toEqual(['src/template.test.ts'])
    expect(selectScriptTests(map, ['scripts/beta.sh'])).toEqual(['src/joined.test.ts'])
    expect(selectScriptTests(map, ['scripts/beta.sh.backup'])).toEqual([])
    expect(selectScriptTests(map, ['scripts/alpha.pyx'])).toEqual([])
    expect(selectScriptTests(map, ['scripts/x/alpha.py'])).toEqual(['src/template.test.ts'])
  })

  it('selects tests for deleted scripts that are absent from disk', () => {
    const files = {
      'src/deleted.test.ts': "execFileSync('bash', ['scripts/removed.sh'])",
      'scripts/kept.sh': 'exit 0',
    }
    expect(select(files, ['scripts/removed.sh'])).toEqual(['src/deleted.test.ts'])
    expect(select(files, ['scripts/removed.sh.backup'])).toEqual([])
  })

  it('selects the dynamic runner for any addition, edit or deletion below scripts/__tests__', () => {
    const files = {
      'src/runner.test.ts': "const DIR = join(ROOT, 'scripts', '__tests__'); readdirSync(DIR).map(name => run(name))",
      'src/other.test.ts': "run('scripts/unrelated.sh')",
      'scripts/__tests__/existing.sh': 'exit 0',
    }
    const changed = ['scripts/__tests__/existing.sh', 'scripts/__tests__/added.py', 'scripts/__tests__/deleted/x.py']
    expect(select(files, changed)).toEqual(['src/runner.test.ts'])
    // The runner enumerates its own directory only: a mapped unrelated script stays untouched.
    expect(select(files, ['scripts/unrelated.sh'])).toEqual(['src/other.test.ts'])
  })

  it('associates unresolved constructions conservatively with scripts/**', () => {
    const map = mapOf({
      'src/unresolved.test.ts': "const script = [ROOT, 'scripts', name].join('/'); run(script)",
      'src/foreign.test.ts': "spawnSync('node', ['web/scripts/app.js'])",
      'src/commented.test.ts': "// TODO spawnSync('bash', ['scripts/old.sh'])\nexpect(1).toBe(1)",
      'src/plain.test.ts': "expect(join(ROOT, 'src', 'x.ts')).toBe('x')",
      'src/exact.test.ts': "run('scripts/anything.py')",
    })
    expect(selectScriptTests(map, ['scripts/anything.py'])).toEqual([
      'src/commented.test.ts', 'src/exact.test.ts', 'src/foreign.test.ts', 'src/unresolved.test.ts',
    ])
    for (const test of ['src/unresolved.test.ts', 'src/foreign.test.ts', 'src/commented.test.ts']) {
      expect(refsOf(map, test), test).toContainEqual(expect.objectContaining({ kind: 'conservative', path: 'scripts/' }))
      expect(selectScriptTests(map, ['scripts/anything.py']), test).toContain(test)
    }
    // A commented-out path is not an exact dependency.
    expect(refsOf(map, 'src/commented.test.ts').map((ref) => ref.kind)).toEqual(['conservative'])
    expect(refsOf(map, 'src/plain.test.ts')).toEqual([])
    expect(selectScriptTests(map, ['scripts/anything.py'])).not.toContain('src/plain.test.ts')
    expect(selectScriptTestsWithReasons(map, ['scripts/anything.py']).find((entry) => entry.test === 'src/unresolved.test.ts').hits)
      .toEqual([{ kind: 'conservative', labels: ['scripts/**'] }])
  })

  it('follows script-to-script references so helper regressions reach the callers tests', () => {
    const files = {
      'src/suite.test.ts': "execFileSync('bash', ['scripts/suite.sh'])",
      'src/plain.test.ts': 'expect(1).toBe(1)',
      'scripts/suite.sh': '#!/usr/bin/env bash\n# source "$ROOT/scripts/old.sh"\nsource "$ROOT/scripts/lib/common.sh"\npython3 "$HERE/helper.py"',
      'scripts/lib/common.sh': '#!/usr/bin/env bash\nsource "$(dirname "$0")/env.sh"',
      'scripts/lib/env.sh': 'export A=1',
      'scripts/helper.py': 'import subprocess, sys\nfrom pathlib import Path\nsubprocess.run([sys.executable, str(Path(__file__).parent / "tools" / "migrate.py")])',
      'scripts/tools/migrate.py': 'print(1)',
    }
    const expected = {
      'scripts/lib/common.sh': 'scripts/suite.sh (changed: scripts/lib/common.sh)',
      'scripts/lib/env.sh': 'scripts/suite.sh (changed: scripts/lib/env.sh)',
      'scripts/helper.py': 'scripts/suite.sh (changed: scripts/helper.py)',
      'scripts/tools/migrate.py': 'scripts/suite.sh (changed: scripts/tools/migrate.py)',
    }
    for (const [changed, label] of Object.entries(expected)) {
      expect(reasons(files, [changed]), changed).toEqual([{ test: 'src/suite.test.ts', hits: [{ kind: 'exact', labels: [label] }] }])
    }
    // A path that only appears in a comment, or that nobody references, is not a mapped helper:
    // it only reaches the tests through the conservative expansion.
    for (const changed of ['scripts/old.sh', 'scripts/lib/unknown.sh']) {
      expect(reasons(files, [changed]), changed).toEqual([{ test: 'src/suite.test.ts', hits: [{ kind: 'unmapped', labels: [`${changed} is not referenced by any test`] }] }])
    }
  })

  it('follows relative references inside JavaScript-like scripts', () => {
    const files = {
      'src/build.test.ts': "execFileSync('node', ['scripts/build.mjs'])",
      'src/plain.test.ts': 'expect(1).toBe(1)',
      'scripts/build.mjs': [
        "import { version } from './lib/version.mjs'",
        "import { join } from 'node:path'",
        "const pack = join(__dirname, 'lib', 'pack.sh')",
        'export { version, pack }',
      ].join('\n'),
      'scripts/lib/version.mjs': 'export const version = 1',
      'scripts/lib/pack.sh': 'exit 0',
    }
    expect(reasons(files, ['scripts/lib/version.mjs'])).toEqual([
      { test: 'src/build.test.ts', hits: [{ kind: 'exact', labels: ['scripts/build.mjs (changed: scripts/lib/version.mjs)'] }] },
    ])
    expect(select(files, ['scripts/lib/pack.sh'])).toEqual(['src/build.test.ts'])
  })

  it('expands to every script-referencing test when a changed script is not mapped', () => {
    const files = {
      'src/a.test.ts': "spawnSync('python3', ['scripts/alpha.py'])",
      'src/b.test.ts': "run(`scripts/${name}.py`)",
      'src/plain.test.ts': 'expect(1).toBe(1)',
      'scripts/alpha.py': 'print(1)',
      'scripts/orphan.sh': 'exit 0',
      'scripts/README.md': 'docs',
      'scripts/alpha.py.backup': 'old',
    }
    expect(select(files, ['scripts/orphan.sh'])).toEqual(['src/a.test.ts', 'src/b.test.ts'])
    expect(reasons(files, ['scripts/orphan.sh'])[0].hits).toEqual([{ kind: 'unmapped', labels: ['scripts/orphan.sh is not referenced by any test'] }])
    // Mapped scripts and non-script files do not expand.
    expect(reasons(files, ['scripts/alpha.py'])).toEqual([
      { test: 'src/a.test.ts', hits: [{ kind: 'exact', labels: ['scripts/alpha.py'] }] },
      { test: 'src/b.test.ts', hits: [{ kind: 'pattern', labels: ['scripts/….py'] }] },
    ])
    expect(select(files, ['scripts/README.md'])).toEqual([])
    expect(select(files, ['scripts/alpha.py.backup'])).toEqual([])
  })

  it('treats an executable without extension as a script, but not an unexecutable or absent path', () => {
    const files = {
      'src/a.test.ts': "spawnSync('python3', ['scripts/alpha.py'])",
      'scripts/tool': 'exit 0',
      'scripts/notes': 'text',
    }
    expect(select(files, ['scripts/tool'], { executable: ['scripts/tool'] })).toEqual(['src/a.test.ts'])
    expect(select(files, ['scripts/notes'])).toEqual([])
    expect(select(files, ['scripts/missing'])).toEqual([])
  })

  it('does not expand for a changed test candidate below scripts/', () => {
    const files = { 'scripts/__tests__/unit.test.ts': "test('unit', () => {})" }
    expect(select(files, ['scripts/__tests__/unit.test.ts'])).toEqual([])
  })

  it('ignores changes outside scripts/ and normalizes changed paths', () => {
    const files = { 'src/a.test.ts': "spawnSync('python3', ['scripts/alpha.py'])" }
    const root = fixture(files)
    const map = generateScriptMap(root, testCandidates(files))
    expect(selectScriptTests(map, ['src/unrelated.ts', 'script/alpha.py', 'package.json'])).toEqual([])
    expect(selectScriptTests(map, [join(root, 'scripts', 'alpha.py'), './scripts/alpha.py', 'scripts/./alpha.py'])).toEqual(['src/a.test.ts'])
    // Absolute candidate paths are accepted as well as repo-relative ones.
    expect(selectScriptTests(generateScriptMap(root, [join(root, 'src', 'a.test.ts')]), ['scripts/alpha.py'])).toEqual(['src/a.test.ts'])
  })

  it('merges duplicate reasons into one entry per test', () => {
    const files = {
      'src/dup.test.ts': "run('scripts/one.sh'); run('scripts/two.sh'); run(join(ROOT, 'scripts', 'one.sh'))",
      'scripts/one.sh': 'exit 0',
      'scripts/two.sh': 'exit 0',
    }
    expect(selectScriptTests(mapOf(files), ['scripts/one.sh', 'scripts/two.sh', 'scripts/one.sh'])).toEqual(['src/dup.test.ts'])
    expect(reasons(files, ['scripts/one.sh', 'scripts/two.sh', 'scripts/one.sh'])).toEqual([
      { test: 'src/dup.test.ts', hits: [{ kind: 'exact', labels: ['scripts/one.sh', 'scripts/two.sh'] }] },
    ])
  })

  it('is regenerated from current source content instead of a stored table', () => {
    const root = fixture({ 'src/edit.test.ts': "run('scripts/before.sh')" })
    const hitKinds = (changed) => selectScriptTestsWithReasons(generateScriptMap(root, ['src/edit.test.ts']), changed).flatMap((entry) => entry.hits.map((hit) => hit.kind))
    expect(hitKinds(['scripts/after.sh'])).toEqual(['unmapped'])
    writeFileSync(join(root, 'src/edit.test.ts'), "run('scripts/after.sh')")
    expect(hitKinds(['scripts/after.sh'])).toEqual(['exact'])
    expect(hitKinds(['scripts/before.sh'])).toEqual(['unmapped'])
  })

  it('keeps a candidate that cannot be read conservative', () => {
    const map = mapOf({ 'src/a.test.ts': "run('scripts/a.sh')" })
    const withMissing = generateScriptMap(map.root, ['src/a.test.ts', 'src/missing.test.ts'])
    expect(refsOf(withMissing, 'src/missing.test.ts')).toEqual([{ kind: 'conservative', path: 'scripts/', unresolved: true }])
    expect(selectScriptTests(withMissing, ['scripts/anything.sh'])).toContain('src/missing.test.ts')
  })

  it('is not confused by apostrophes, regular expressions or nested templates', () => {
    const map = mapOf({
      'src/prose.test.ts': [
        "it(\"doesn't touch the user's data\", () => {",
        "  const re = /['\"]/g",
        "  expect(re.test(\"'\")).toBe(true)",
        "  run('scripts/quoted.sh')",
        '})',
      ].join('\n'),
      'src/nested.test.ts': 'run(`scripts/${`pre-${name}`}.ts`)',
    })
    expect(refsOf(map, 'src/prose.test.ts')).toEqual([{ kind: 'exact', path: 'scripts/quoted.sh' }])
    expect(selectScriptTests(map, ['scripts/pre-x.ts'])).toEqual(['src/nested.test.ts'])
    expect(selectScriptTests(map, ['scripts/pre-x.ts.backup'])).toEqual([])
  })
})
