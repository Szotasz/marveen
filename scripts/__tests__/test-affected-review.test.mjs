// Source-review regressions. Run only when the normal test window is available.
import { afterEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile, generateScriptMap, selectScriptTests, selectionReport } from '../test-affected.mjs'

const roots = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'affected-review-'))
  roots.push(root)
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true })
    writeFileSync(join(root, file), content)
  }
  return root
}

it('retains ambiguous template-expression dependencies alongside exact references and another mapped test', () => {
  const root = fixture({
    'src/a.test.mjs': "run('scripts/known.sh'); run(`${join(ROOT, 'scripts', name)}`)",
    'src/b.test.mjs': "run('scripts/other.sh')",
  })
  const map = generateScriptMap(root, ['src/a.test.mjs', 'src/b.test.mjs'])
  expect(selectScriptTests(map, ['scripts/other.sh'])).toEqual(['src/a.test.mjs', 'src/b.test.mjs'])
})

it('retains the caller of a deleted extensionless executable absent from disk', () => {
  const root = fixture({ 'src/tool.test.mjs': "execFileSync('scripts/tool')" })
  const map = generateScriptMap(root, ['src/tool.test.mjs'])
  expect(selectScriptTests(map, ['scripts/tool'])).toEqual(['src/tool.test.mjs'])
  expect(selectScriptTests(map, ['scripts/tool.backup'])).toEqual([])
})

it('prints a reason when a template pattern is the only reason for selection', () => {
  const selection = new Map([['src/template.test.mjs', {
    graph: false, changedTest: false, script: new Map([['pattern', ['scripts/….py']]]),
  }]])
  expect(selectionReport({ header: 'fixture', changed: ['scripts/x.py'], candidateCount: 1, selection }))
    .toContain('src/template.test.mjs  script:template scripts/….py')
})

it('terminates an actually hanging subprocess with a nonzero deadline result', async () => {
  const result = await execFile(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    cwd: tmpdir(), timeoutMs: 50, stderr: { write() {} },
  })
  expect(result.code).toBe(124)
  expect(result.timedOut).toBe(true)
  expect(result.errors).toContain('deadline exceeded')
}, 15_000)
