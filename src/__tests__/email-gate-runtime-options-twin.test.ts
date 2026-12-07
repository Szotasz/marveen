// EMAILGATEOPT1207: the two mail gates read an interpreter's own options from one table each (runtimeArgs /
// pythonArgs in email-send-gate.mjs, _runtime_args / _python_args in outgoing-copy-gate.py). The tables are copies;
// this pins them equal, option by option and kind by kind, so an option added to one gate cannot be missing from the
// other. Nothing is executed.
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error -- plain .mjs hook script, no types
import { RUNTIME_OPTS, PNPM_OPTS, runtimeArgs, pythonArgs, pkgRunnerArgs, gateDecision } from '../../scripts/email-send-gate.mjs'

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
    expect(py('g._PNPM_OPTS', null), 'pnpm').toEqual(Object.fromEntries([...(PNPM_OPTS as Map<string, string>)].sort()))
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
    ['bun', ['--cwd', 'd', '-c', 'b.toml', 'a.ts']], ['bun', ['--config=b.toml', 'run', 'dev']],
    ['deno', ['run', '--lock', 'deno.lock', 'a.ts']], ['deno', ['run', '--lock', '-A', 'a.ts']], ['deno', ['run', '--lock=x', 'a.ts']],
    ['bun', ['--config', 'b.mjs', 'a.ts']], ['bun', ['--timeout', '5', 'a.ts']], ['bun', ['test', '--timeout', '5', 'a.ts']],
    ['bun', ['test', '--filter', 'x', 'a.ts']], ['bun', ['run', '--filter', 'x', 'dev']],
  ]
  it('runtimeArgs and _runtime_args agree on every command line', () => {
    const pyOut = py('[g._runtime_args(p, r) for p, r in inp]', runtimeLines) as Array<Record<string, unknown>>
    runtimeLines.forEach(([prog, rest], i) => {
      const j = runtimeArgs(prog, rest)
      const p = pyOut[i]
      const label = `${prog} ${rest.join(' ')}`
      expect({ scripts: p.scripts, multi: p.multi, code: p.code, shell: p.shell, preloads: p.preloads, envFiles: p.env_files,
        runNames: p.run_names, configs: p.configs, cwdOpt: p.cwd_opt, inner: p.inner, undecidable: p.undecidable }, label).toEqual({
        scripts: j.scripts, multi: j.multi, code: j.code, shell: j.shell, preloads: j.preloads, envFiles: j.envFiles,
        runNames: j.runNames, configs: j.configs, cwdOpt: j.cwdOpt, inner: j.inner ? [j.inner.prog, j.inner.rest] : null,
        undecidable: j.undecidable })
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

  const pkgLines: Array<[string, string[]]> = [
    ['bunx', ['tsx', 'a.ts']], ['bunx', ['--bun', 'tsx', '-e', 'x']], ['pnpm', ['exec', 'tsx', 'a.ts']],
    ['pnpm', ['-C', '.', '--filter', 'app', 'exec', 'tsx', 'a.ts']], ['pnpm', ['dlx', '--package', 'tsx', 'tsx', 'a.ts']],
    ['pnpm', ['exec', '-c', 'node a.mjs']], ['pnpm', ['exec', '--frobnicate', 'x']], ['pnpm', ['--frobnicate', 'install']],
    ['pnpm', ['install']], ['npm', ['exec', '--', 'tsx', 'a.ts']], ['npm', ['x', '-y', 'tsx', 'a.ts']],
    ['npm', ['exec', '-c', 'node a.mjs']], ['npm', ['--prefix', 'd', 'exec', 'tsx', 'a.ts']], ['npm', ['ci']],
    ['yarn', ['dlx', 'tsx', 'a.ts']], ['yarn', ['exec', 'node', 'a.mjs']], ['yarn', ['dlx', '-q', 'tsx']], ['yarn', ['install']],
  ]
  it('pkgRunnerArgs and _pkg_runner_args agree on every package-manager command line', () => {
    const pyOut = py('[g._pkg_runner_args(p, r) for p, r in inp]', pkgLines) as Array<Record<string, unknown>>
    pkgLines.forEach(([prog, rest], i) => {
      const j = pkgRunnerArgs(prog, rest)
      const p = pyOut[i]
      expect({ inner: p.inner, shell: p.shell, undecidable: p.undecidable }, `${prog} ${rest.join(' ')}`)
        .toEqual({ inner: j.inner ? [j.inner.prog, j.inner.rest] : null, shell: j.shell, undecidable: j.undecidable })
    })
  })
})

// Dani 38742 B2: the user's own bunfig ($XDG_CONFIG_HOME/.bunfig.toml, then ~/.bunfig.toml) is read by both gates.
// Both read the environment at decision time, so each case sets XDG_CONFIG_HOME and HOME to its own temp folders.
describe("the user's bunfig preload is judged by both gates", () => {
  const sender = "import nodemailer from 'node" + "mailer'\nawait nodemailer.createTransport({}).sendMail({})\n"
  function decide(env: { XDG_CONFIG_HOME?: string, HOME: string }, cwd: string, command: string): [boolean, boolean] {
    const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME }
    const pyEnv: Record<string, string | undefined> = { ...process.env, ...env }
    if (env.XDG_CONFIG_HOME === undefined) delete pyEnv.XDG_CONFIG_HOME
    let sub: boolean
    try {
      if (env.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME
      process.env.HOME = env.HOME
      sub = gateDecision('Bash', { command }, null, cwd).deny
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
    const main = execFileSync('python3', ['-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gate", ${JSON.stringify(GATE_PY)})
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
inp = json.load(sys.stdin)
print(json.dumps(bool(g.is_send_invocation(inp["cmd"], cwd=inp["cwd"]) or g.script_run_sends(inp["cmd"], inp["cwd"]))))
`], { encoding: 'utf-8', input: JSON.stringify({ cmd: command, cwd }), env: pyEnv as NodeJS.ProcessEnv }).trim()
    return [sub, JSON.parse(main) as boolean]
  }
  function dirWith(files: Record<string, string>): string {
    const d = mkdtempSync(join(tmpdir(), 'email-gate-userbunfig-'))
    for (const [n, b] of Object.entries(files)) {
      mkdirSync(join(d, n, '..'), { recursive: true })
      writeFileSync(join(d, n), b)
    }
    return d
  }

  it('$XDG_CONFIG_HOME/.bunfig.toml and ~/.bunfig.toml preloads are sends; clean folders are not', () => {
    const lib = dirWith({ 'pre.mjs': sender })
    const pre = join(lib, 'pre.mjs')
    const cwd = dirWith({ 'ok.mjs': 'console.log(1)\n' })
    const cleanHome = dirWith({})
    const xdg = dirWith({ '.bunfig.toml': `preload = ["${pre}"]\n` })
    const home = dirWith({ '.bunfig.toml': `preload = ["${pre}"]\n` })
    expect(decide({ XDG_CONFIG_HOME: xdg, HOME: cleanHome }, cwd, 'bun ok.mjs'), 'XDG_CONFIG_HOME').toEqual([true, true])
    expect(decide({ HOME: home }, cwd, 'bun ok.mjs'), 'HOME, no XDG_CONFIG_HOME').toEqual([true, true])
    expect(decide({ XDG_CONFIG_HOME: cleanHome, HOME: cleanHome }, cwd, 'bun ok.mjs'), 'clean').toEqual([false, false])
  })
})
