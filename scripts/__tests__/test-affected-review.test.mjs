// Source-review regressions. Run only when the normal test window is available.
import { afterEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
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

it('retains ambiguous concatenations and computed join segments alongside other mapped callers', () => {
  const root = fixture({
    'src/a.test.mjs': "run('scripts/known.sh'); run('scripts/tool-' + name + '.sh')",
    'src/b.test.mjs': "run('scripts/tool-x.sh')",
    'src/c.test.mjs': "run(join(ROOT, 'scripts', 'tool-', name))",
  })
  expect(selectScriptTests(generateScriptMap(root, ['src/a.test.mjs', 'src/b.test.mjs', 'src/c.test.mjs']), ['scripts/tool-x.sh']))
    .toEqual(['src/a.test.mjs', 'src/b.test.mjs', 'src/c.test.mjs'])
})

it('accepts empty template substitutions even when another test directly maps the change', () => {
  const root = fixture({
    'src/a.test.mjs': 'run(`scripts/${prefix}tool.py`)',
    'src/b.test.mjs': "run('scripts/tool.py')",
  })
  expect(selectScriptTests(generateScriptMap(root, ['src/a.test.mjs', 'src/b.test.mjs']), ['scripts/tool.py']))
    .toEqual(['src/a.test.mjs', 'src/b.test.mjs'])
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

it.runIf(process.platform === 'linux')('kills a TERM-ignoring descendant even after its leader closes', async () => {
  const root = fixture({})
  const marker = join(root, 'descendant.pid')
  const descendant = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000)`
  const leader = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {stdio:'ignore'}); setInterval(() => {}, 1000)`
  const result = await execFile(process.execPath, ['-e', leader], { cwd: root, timeoutMs: 3000, stderr: { write() {} } })
  expect(result.code).toBe(124)
  const pid = Number(readFileSync(marker, 'utf8'))
  expect(Number.isInteger(pid) && pid > 0).toBe(true)
  const running = () => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] !== 'Z'
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return false
      throw error
    }
  }
  for (let attempt = 0; attempt < 200 && running(); attempt++) await delay(10)
  expect(running()).toBe(false)
}, 15_000)
