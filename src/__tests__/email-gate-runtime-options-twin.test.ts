// EMAILGATEOPT1207: the two mail gates read an interpreter's own options from one table each (runtimeArgs /
// pythonArgs in email-send-gate.mjs, _runtime_args / _python_args in outgoing-copy-gate.py). The tables are copies;
// this pins them equal, option by option and kind by kind, so an option added to one gate cannot be missing from the
// other. Nothing is executed.
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
// @ts-expect-error -- plain .mjs hook script, no types
import { RUNTIME_OPTS, runtimeArgs, pythonArgs } from '../../scripts/email-send-gate.mjs'

const GATE_PY = join(__dirname, '..', '..', 'scripts', 'hooks', 'outgoing-copy-gate.py')

function py(expr: string, input: unknown): unknown {
  const out = execFileSync('python3', ['-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gate", ${JSON.stringify(GATE_PY)})
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
inp = json.load(sys.stdin)
print(json.dumps(${expr}))
`], { encoding: 'utf-8', input: JSON.stringify(input) })
  return JSON.parse(out.trim())
}

describe('runtime option tables: the JS gate and the python twin hold the same options with the same kinds', () => {
  it('every runtime table is equal', () => {
    const pyTables = py('{k: v for k, v in g._RUNTIME_OPTS.items()}', null) as Record<string, Record<string, string>>
    const js = Object.fromEntries(Object.entries(RUNTIME_OPTS as Record<string, Map<string, string>>)
      .map(([k, m]) => [k, Object.fromEntries([...m].sort())]))
    expect(Object.keys(pyTables).sort()).toEqual(Object.keys(js).sort())
    for (const k of Object.keys(js)) expect(pyTables[k], k).toEqual(js[k])
  })

  // the same command lines through both parsers: scripts, code, preloads, env files, package scripts, undecidable
  const runtimeLines: Array<[string, string[]]> = [
    ['node', ['--no-warnings', '--title', 't', 'a.mjs', '--x']],
    ['node', ['-r', './p.mjs', '--import=q', '--env-file=e.env', 'a.mjs']],
    ['node', ['--max-old-space-size', '4096', 'a.mjs']],
    ['node', ['--frobnicate', 'a.mjs']],
    ['node', ['-pe', '1+1']], ['node', ['-p', 'x', 'y']], ['node', ['--eval=x', 'a.mjs']],
    ['node', ['--test', 'a.mjs', 'b.mjs', '>', 'out.log', '2>&1']], ['node', ['--check', 'a.mjs']],
    ['node', ['--run', 'build']], ['node', ['--no_warnings', 'a.mjs']],
    ['tsx', ['watch', '--tsconfig', 't.json', 'a.ts']], ['ts-node', ['-P', 't.json', '-p', 'a.ts']],
    ['npx', ['-y', 'tsx@4', '--no-cache', 'a.ts']], ['npx', ['-c', 'node a.mjs']], ['npx', ['--node-options', 'x', 'tsx']],
    ['deno', ['run', '-A', '--allow-net=x', '--unstable-kv', 'a.ts']], ['deno', ['test', 'a.ts', 'b.ts']],
    ['deno', ['eval', 'x']], ['deno', ['task', 'dev']], ['deno', ['check', 'a.ts']], ['deno', ['run', '--eval-file=a.ts,b.ts', 'c.ts']],
    ['bun', ['--smol', 'run', 'a.ts']], ['bun', ['dev']], ['bun', ['test', '--randomize', '--seed', '4', 'a.ts']],
    ['bun', ['exec', 'echo hi']], ['bun', ['x', 'tsx', 'a.ts']], ['bun', ['install']], ['bun', ['-e', 'x']],
  ]
  it('runtimeArgs and _runtime_args agree on every command line', () => {
    const pyOut = py('[g._runtime_args(p, r) for p, r in inp]', runtimeLines) as Array<Record<string, unknown>>
    runtimeLines.forEach(([prog, rest], i) => {
      const j = runtimeArgs(prog, rest)
      const p = pyOut[i]
      const label = `${prog} ${rest.join(' ')}`
      expect({ scripts: p.scripts, multi: p.multi, code: p.code, shell: p.shell, preloads: p.preloads, envFiles: p.env_files,
        runNames: p.run_names, inner: p.inner, undecidable: p.undecidable }, label).toEqual({
        scripts: j.scripts, multi: j.multi, code: j.code, shell: j.shell, preloads: j.preloads, envFiles: j.envFiles,
        runNames: j.runNames, inner: j.inner ? [j.inner.prog, j.inner.rest] : null, undecidable: j.undecidable })
    })
  })

  const pythonLines: string[][] = [
    ['-u', 's.py'], ['-bW', 'ignore', 's.py'], ['-uX', 'importtime', 's.py'], ['-Wignore', 's.py'], ['-X', 'presite=m', 's.py'],
    ['-W', 'error::pkg.mod.Warn', 's.py'], ['-Ic', 'code'], ['-um', 'mod'], ['-mmod'], ['--frobnicate', 's.py'], ['-Z', 's.py'],
    ['--check-hash-based-pycs', 'always', 's.py'], ['--check-hash-based-pycs=never', 's.py'], ['--', 's.py'], ['-'],
    ['<', 'in.txt'], ['2>&1', 's.py'], ['>', 'out', 's.py'], ['--version'], ['-I', '-S', 's.py'],
  ]
  it('pythonArgs and _python_args agree on every argument list', () => {
    const pyOut = py('[g._python_args(r) for r in inp]', pythonLines) as Array<Record<string, unknown>>
    pythonLines.forEach((rest, i) => {
      const j = pythonArgs(rest)
      const p = pyOut[i]
      expect({ script: p.script, stdin: p.stdin, stdinRedirect: p.stdin_redirect, code: p.code, module: p.module,
        imports: p.imports, undecidable: p.undecidable }, rest.join(' ')).toEqual(j)
    })
  })
})
