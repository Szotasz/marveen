import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { generateScriptMap, selectScriptTests } from '../test-affected.mjs'

const roots = []
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })))
function selection(files, changed, links = {}) {
  const root = mkdtempSync(join(tmpdir(), 'affected-pr3234-'))
  roots.push(root)
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), source)
  }
  for (const [name, target] of Object.entries(links)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    symlinkSync(target, join(root, name))
  }
  return selectScriptTests(generateScriptMap(root, Object.keys(files).filter(p => p.endsWith('.test.ts'))), changed)
}

describe('PR3234 measured false-green dependency shapes', () => {
  for (const statement of ['from helper import(value)', 'from helper import (value)', 'from helper import(\n    value,\n)']) {
    it(`follows a parenthesized Python from-import: ${statement}`, () => {
      expect(selection({
        'src/hook.test.ts': "run('scripts/hooks/guard.py')",
        'src/direct.test.ts': "run('scripts/hooks/helper.py')",
        'scripts/hooks/guard.py': statement,
        'scripts/hooks/helper.py': 'value = 1',
      }, ['scripts/hooks/helper.py'])).toEqual(['src/direct.test.ts', 'src/hook.test.ts'])
    })
  }

  for (const statement of ['if __name__ == "__main__": import helper', 'marker = "#"; import helper']) {
    it(`follows a Python sibling import after a conditional or string: ${statement}`, () => {
      expect(selection({
        'src/hook.test.ts': "run('scripts/hooks/guard.py')",
        'src/direct.test.ts': "run('scripts/hooks/helper.py')",
        'scripts/hooks/guard.py': statement,
        'scripts/hooks/helper.py': 'value = 1',
      }, ['scripts/hooks/helper.py'])).toEqual(['src/direct.test.ts', 'src/hook.test.ts'])
    })
  }

  it('ignores Python import text inside comments and quoted strings', () => {
    expect(selection({
      'src/hook.test.ts': "run('scripts/hooks/guard.py')",
      'src/direct.test.ts': "run('scripts/hooks/helper.py')",
      'scripts/hooks/guard.py': '# import helper\nx = "import helper"\ny = """\nimport helper\n"""',
      'scripts/hooks/helper.py': 'value = 1',
    }, ['scripts/hooks/helper.py'])).toEqual(['src/direct.test.ts'])
  })

  for (const statement of [
    "import { read } from /* source module */ '../src/files.js'",
    "import /* source module */ '../src/files.js'",
    "export { read } from // source module\n '../src/files.js'",
    "const files = require(/* source module */ '../src/files.js')",
    "import(/* source module */ '../src/files.js')",
  ]) {
    it(`follows a comment-separated local module: ${statement}`, () => {
      expect(selection({
        'src/upload.test.ts': "run('scripts/upload.ts')",
        'scripts/upload.ts': statement,
        'src/files.ts': 'export const read = 1',
      }, ['src/files.ts'])).toEqual(['src/upload.test.ts'])
    })
  }

  it('follows a semicolon-separated Python sibling import with a direct consumer', () => {
    expect(selection({
      'src/hook.test.ts': "run('scripts/hooks/guard.py')",
      'src/direct.test.ts': "run('scripts/hooks/helper.py')",
      'scripts/hooks/guard.py': 'import os; from helper import value; import sys',
      'scripts/hooks/helper.py': 'value = 1',
    }, ['scripts/hooks/helper.py'])).toEqual(['src/direct.test.ts', 'src/hook.test.ts'])
  })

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

  it('handles Python aliases, relative from-imports and a sibling cycle', () => {
    const files = {
      'src/hook.test.ts': "run('scripts/hooks/guard.py')",
      'scripts/hooks/guard.py': 'import helper as h, os',
      'scripts/hooks/helper.py': 'from .leaf import value',
      'scripts/hooks/leaf.py': 'from . import helper\nvalue = 1',
    }
    expect(selection(files, ['scripts/hooks/leaf.py'])).toEqual(['src/hook.test.ts'])
  })

  it('includes package initializers and multiline from-imported local submodules', () => {
    const files = {
      'src/hook.test.ts': "run('scripts/guard.py')",
      'scripts/guard.py': 'from pkg import (\n    helper,\n)',
      'scripts/pkg/__init__.py': '',
      'scripts/pkg/helper.py': 'value = 1',
      'src/direct.test.ts': "run('scripts/pkg/helper.py')",
    }
    expect(selection(files, ['scripts/pkg/__init__.py'])).toContain('src/hook.test.ts')
    expect(selection(files, ['scripts/pkg/helper.py'])).toEqual(['src/direct.test.ts', 'src/hook.test.ts'])
  })

  it('resolves extensionless local imports and re-export cycles', () => {
    const files = {
      'src/upload.test.ts': "run('scripts/upload.ts')",
      'scripts/upload.ts': "import '../src/files'",
      'src/files.ts': "export { read } from './reader.js'",
      'src/reader.ts': "export { read } from './files.js'",
    }
    expect(selection(files, ['src/reader.ts'])).toEqual(['src/upload.test.ts'])
  })

  it('keeps the direct module edge when the .ts source has been deleted', () => {
    const files = {
      'src/upload.test.ts': "run('scripts/upload.ts')",
      'scripts/upload.ts': "import '../src/files.js'",
    }
    expect(selection(files, ['src/files.ts'])).toEqual(['src/upload.test.ts'])
  })

  it('does not broaden conservative scripts references to unrelated src modules', () => {
    const files = {
      'src/dynamic.test.ts': "run(['scripts', name].join('/'))",
      'src/upload.test.ts': "run('scripts/upload.ts')",
      'scripts/upload.ts': "import '../src/files.js'",
      'src/files.ts': 'export {}',
    }
    // A reachable script still justifies its dynamic scripts/** caller.
    expect(selection(files, ['src/files.ts'])).toEqual(['src/dynamic.test.ts', 'src/upload.test.ts'])
    expect(selection(files, ['src/other.ts'])).toEqual([])
  })

  it('does not traverse symlinked or hidden local source modules', () => {
    const files = {
      'src/upload.test.ts': "run('scripts/upload.ts')",
      'scripts/upload.ts': "import '../src/link.js'; import '../.hidden/module.js'",
      'src/actual.ts': "import './target.js'",
      'src/target.ts': 'export {}',
      '.hidden/module.ts': "import '../src/target.js'",
    }
    expect(selection(files, ['src/target.ts'], { 'src/link.ts': 'actual.ts' })).toEqual([])
    files['scripts/upload.ts'] = "import '../src/actual.js'"
    expect(selection(files, ['src/target.ts'])).toEqual(['src/upload.test.ts'])
  })
})
