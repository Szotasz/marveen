import { describe, it, expect } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, pythonArgs, runtimeArgs } from '../../scripts/email-send-gate.mjs'

// EMAILGATEOPT1207: the sub-agent gate looked for the script only as the first word after the interpreter, so an
// interpreter option in between (`node --no-warnings x.mjs`, `tsx --tsconfig t.json x.ts`, `python3 -uX utf8 x.py`)
// hid the script from the content check. The runtimes' own options are read now (per runtime: no value, a value, code,
// a preloaded module, an env file, a package script), an option the gate cannot read is a send, and what a runtime
// loads BEFORE the script (-r / --import / --preload / NODE_OPTIONS / --env-file / -W category) is judged as well.

const JS_SENDER = "import nodemailer from 'nodemailer'\nawait nodemailer.createTransport({ host: 'mail.example.invalid' }).sendMail({})\n"
const JS_OK = 'console.log(1)\n'
const PY_SENDER = "import smtplib\nsmtplib.SMTP('mail.example.invalid').sendmail('a', 'b', 'c')\n"
const PY_OK = 'print(1)\n'
const JS_CODE = "require('nodemailer').createTransport({}).sendMail({})"
const PY_CODE = "import smtplib; smtplib.SMTP('x').sendmail('a','b','c')"

function workdir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'email-gate-opt-'))
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), body)
  }
  return dir
}

const FILES = {
  's.mjs': JS_SENDER, 's.ts': JS_SENDER, 'ok.mjs': JS_OK, 'ok.ts': JS_OK,
  's.py': PY_SENDER, 'ok.py': PY_OK, 'sendmod.py': PY_SENDER,
  'nodeopts.env': 'FOO=1\nNODE_OPTIONS="--require ./s.mjs"\n', 'plain.env': 'FOO=1\n',
  'package.json': JSON.stringify({ scripts: { send: 'node s.mjs', build: 'node ok.mjs' } }),
  'deno.json': JSON.stringify({ tasks: { send: 'deno run -A s.ts', build: 'deno run ok.ts' } }),
}
const cwd = workdir(FILES)
const bash = (command: string) => gateDecision('Bash', { command }, null, cwd)
const denies = (cmds: string[]) => { for (const c of cmds) expect(bash(c).deny, c).toBe(true) }
const allows = (cmds: string[]) => { for (const c of cmds) expect(bash(c).deny, c).toBe(false) }

describe('the script is found past the interpreter options (EMAILGATEOPT1207)', () => {
  it('node / nodejs: options without a value, with a value (both spellings), and --', () => {
    denies([
      'node s.mjs', // control: the plain form was always a send
      'node --permission --allow-fs-read=s.mjs s.mjs',
      'node --no-warnings s.mjs',
      'nodejs --no-warnings s.mjs',
      'node --title x s.mjs',
      'node --title=x s.mjs',
      'node --max-old-space-size=4096 s.mjs',
      'node --max_old_space_size=4096 s.mjs',
      'node --watch s.mjs',
      'node --inspect s.mjs',
      'node --inspect=9229 s.mjs',
      'node --enable-source-maps --no-deprecation --conditions dev s.mjs',
      'node -- s.mjs',
      'node --no-warnings s.mjs > out.log 2>&1',
    ])
    allows([
      'node --no-warnings ok.mjs',
      'node --title x ok.mjs',
      'node --max-old-space-size=4096 ok.mjs',
      'node --watch ok.mjs > out.log 2>&1',
    ])
  })

  it('node --test runs every file it names; --check runs none (its preloads do run)', () => {
    denies(['node --test s.mjs', 'node --test ok.mjs s.mjs', 'node --test --test-name-pattern x ok.mjs s.mjs'])
    allows(['node --test ok.mjs', 'node --check s.mjs', 'node -c s.mjs'])
    denies(['node --check -r ./s.mjs ok.mjs'])
  })

  it('tsx / ts-node: their own options and node\'s', () => {
    denies([
      'tsx --tsconfig t.json s.ts', 'tsx --no-cache s.ts', 'tsx watch s.ts', 'tsx watch --clear-screen=false s.ts',
      'tsx --no-warnings s.ts',
      'ts-node -P tsconfig.json s.ts', 'ts-node -T s.ts', 'ts-node --transpile-only --files s.ts',
    ])
    allows(['tsx --tsconfig t.json ok.ts', 'tsx watch ok.ts', 'ts-node -T ok.ts'])
  })

  it('deno / bun: run, test and the bare form, past their options', () => {
    denies([
      'deno run -A s.ts', 'deno run --allow-net s.ts', 'deno run --allow-read=. s.ts', 'deno run --config c.json s.ts',
      'deno -q run s.ts', 'deno test --allow-env s.ts', 'deno s.ts',
      'bun --smol s.ts', 'bun run --hot s.ts', 'bun test --randomize --seed 4 s.ts', 'bun --cwd . s.ts',
    ])
    allows([
      'deno run -A ok.ts', 'deno test --allow-env --allow-read ok.ts', 'deno check s.ts', 'deno fmt s.ts',
      'bun --smol ok.ts', 'bun test --randomize --seed 4 ok.ts', 'bun install', 'bun test --randomize > t.log 2>&1',
    ])
    // a redirection target is no test file, also when a variable names it
    allows(['bun test --randomize --seed 4 ok.ts > $LOG 2>&1', 'node --test ok.mjs > "$OUT" 2>&1', 'deno test -A ok.ts 2>$ERR'])
  })

  it('npx: its own options before the runner, the runner\'s own after it', () => {
    denies([
      'npx -y tsx s.ts', 'npx --yes tsx s.ts', 'npx tsx --tsconfig t.json s.ts', 'npx -p tsx tsx s.ts',
      'npx tsx@4 s.ts', 'npx --yes node --no-warnings s.mjs',
    ])
    allows(['npx -y tsx ok.ts', 'npx tsc --noEmit -p .', 'npx --yes prettier --check .'])
  })

  it('python: a cluster that ends in a value letter, and a value option in the next word', () => {
    denies(['python3 -uX utf8 s.py', 'python3 -uW ignore s.py', 'python3 -IuB s.py', 'python3 -X utf8 -W ignore s.py',
      'python3 --check-hash-based-pycs always s.py', 'python3 -u s.py > out.log'])
    allows(['python3 -uX utf8 ok.py', 'python3 -uW ignore ok.py', 'python3 -IuB ok.py', 'python3 -W ignore::DeprecationWarning ok.py'])
  })
})

describe('what a runtime loads before the script is judged too (EMAILGATEOPT1207)', () => {
  it('a preloaded module given by path: -r / --require / --import / --loader / --test-reporter / --preload', () => {
    denies([
      'node -r ./s.mjs ok.mjs', 'node --require=./s.mjs ok.mjs', 'node --import ./s.mjs ok.mjs',
      `node --import ${pathToFileURL(join(cwd, 's.mjs')).href} ok.mjs`, 'node --loader ./s.mjs ok.mjs',
      'node --experimental-loader=./s.mjs ok.mjs', 'node --test-reporter=./s.mjs --test ok.mjs',
      'tsx -r ./s.mjs ok.ts', 'ts-node -r ./s.mjs ok.ts', 'bun --preload ./s.mjs ok.ts', 'bun -r ./s.mjs ok.ts',
      'deno run --preload ./s.ts ok.ts', 'node -r $X ok.mjs',
    ])
    // a package name is an installed module (as python -m): not read here
    allows(['node --import tsx ok.mjs', 'node -r dotenv/config ok.mjs', 'node --import ./ok.mjs ok.mjs', 'node --test-reporter spec --test ok.mjs'])
  })

  it('a data: URL module is code', () => {
    denies([`node --import 'data:text/javascript,${encodeURIComponent(JS_CODE)}' ok.mjs`,
      `node --import data:text/javascript;base64,${Buffer.from(JS_CODE).toString('base64')} ok.mjs`])
    allows([`node --import 'data:text/javascript,${encodeURIComponent('console.log(1)')}' ok.mjs`])
  })

  it('NODE_OPTIONS on the command line and in an --env-file', () => {
    denies([
      'NODE_OPTIONS="--require ./s.mjs" node ok.mjs', 'env NODE_OPTIONS="--import ./s.mjs" node ok.mjs',
      'export NODE_OPTIONS="--require ./s.mjs"; node ok.mjs', 'NODE_OPTIONS="--frobnicate" node ok.mjs',
      'node --env-file=nodeopts.env ok.mjs', 'node --env-file nodeopts.env ok.mjs', 'node --env-file-if-exists=$E ok.mjs',
    ])
    allows(['NODE_OPTIONS="--max-old-space-size=4096" node ok.mjs', 'node --env-file=plain.env ok.mjs',
      'node --env-file-if-exists=missing.env ok.mjs'])
  })

  it('a code string, in every spelling the runtime reads one', () => {
    denies([
      `node --eval="${JS_CODE}"`, `node -p "${JS_CODE}"`, `node --print "${JS_CODE}"`, `node -pe "${JS_CODE}"`,
      `node -p -e "${JS_CODE}"`, `node --input-type=module -e "${JS_CODE}"`, `tsx -e "${JS_CODE}"`,
      `bun -e "${JS_CODE}"`, `bun --print "${JS_CODE}"`, `deno eval "${JS_CODE}"`, `npx -c 'node s.mjs'`,
      `bun exec 'node s.mjs'`, `python3 -Ic "${PY_CODE}"`, `python3 -uc "${PY_CODE}"`, `python3 -IBc "${PY_CODE}"`,
    ])
    allows(['node -p 1+1', 'node -e "console.log(1)" s.mjs', 'deno eval "console.log(1)"', 'python3 -Ic "print(1)"'])
  })

  it('a package script run by the runtime (--run, bun run, deno task)', () => {
    denies(['node --run send', 'bun run send', 'bun send', 'deno task send'])
    allows(['node --run build', 'bun run build', 'deno task build', 'node --run nosuch'])
  })

  it('python -W category and -X presite import a module before the script', () => {
    denies(['python3 -W error::sendmod.Warn ok.py', 'python3 -Werror::sendmod.Warn ok.py', 'python3 -X presite=sendmod ok.py'])
    allows(['python3 -W error::urllib3.exceptions.InsecureRequestWarning ok.py'])
  })
})

describe('an option the gate cannot read is a send (EMAILGATEOPT1207)', () => {
  it('unknown options, V8 values without =, and options that load files this gate does not read', () => {
    denies([
      'node --frobnicate ok.mjs', 'node --i ok.mjs', 'node -Z ok.mjs', 'node --stack-size 900 ok.mjs',
      'node --experimental-config-file=c.json ok.mjs', 'node --experimental-default-config-file ok.mjs',
      'node --snapshot-blob b.blob ok.mjs', 'tsx --frobnicate ok.ts', 'ts-node --frobnicate ok.ts',
      'deno run --frobnicate ok.ts', 'bun --frobnicate ok.ts', 'npx --frobnicate tsx ok.ts', 'npx --node-options=x tsx ok.ts',
      'python3 -Z ok.py', 'python3 --frobnicate ok.py', 'python3 -uZ ok.py',
    ])
  })

  it('a test file named by a variable is a send, as `node $f` is (ISSUE2582); a quoted pattern only when addressed', () => {
    denies(['node --test $F', 'deno test -A "$F"'])
    allows([`node --test 'test/*.test.mjs'`])
    denies([`node --test 'test/*.test.mjs' --to a@example.invalid`])
  })
})

describe('the parsers (EMAILGATEOPT1207)', () => {
  it('runtimeArgs reads values, code, preloads and operands per runtime', () => {
    expect(runtimeArgs('node', ['--title', 'x', 'a.mjs', '--b']).scripts).toEqual(['a.mjs'])
    expect(runtimeArgs('node', ['--no-warnings', 'a.mjs']).scripts).toEqual(['a.mjs'])
    expect(runtimeArgs('node', ['--test', 'a.mjs', 'b.mjs']).scripts).toEqual(['a.mjs', 'b.mjs'])
    expect(runtimeArgs('node', ['-e', 'X', 'a.mjs'])).toMatchObject({ scripts: [], code: ['X'] })
    expect(runtimeArgs('node', ['-p', 'X'])).toMatchObject({ scripts: [], code: ['X'] })
    expect(runtimeArgs('node', ['-r', './p.js', '--import', 'tsx', 'a.mjs']).preloads).toEqual(['./p.js', 'tsx'])
    expect(runtimeArgs('node', ['--check', 'a.mjs']).scripts).toEqual([])
    expect(runtimeArgs('node', ['--frob', 'a.mjs']).undecidable).toBe(true)
    expect(runtimeArgs('ts-node', ['-p', '-e', 'X'])).toMatchObject({ code: ['X'], scripts: [] })
    expect(runtimeArgs('bun', ['run', 'dev']).runNames).toEqual(['dev'])
    expect(runtimeArgs('npx', ['-y', 'tsx@4', 'a.ts']).inner).toEqual({ prog: 'tsx', rest: ['a.ts'] })
    expect(runtimeArgs('deno', ['test', '-A', 'a.ts', 'b.ts']).scripts).toEqual(['a.ts', 'b.ts'])
  })

  it('pythonArgs reads clusters, values and the end of options', () => {
    expect(pythonArgs(['-uX', 'utf8', 'a.py']).script).toBe('a.py')
    expect(pythonArgs(['-Xutf8', 'a.py']).script).toBe('a.py')
    expect(pythonArgs(['-Ic', 'C']).code).toBe('C')
    expect(pythonArgs(['-um', 'mod']).module).toBe('mod')
    expect(pythonArgs(['-W', 'error::pkg.mod.Warn', 'a.py']).imports).toEqual(['pkg.mod'])
    expect(pythonArgs(['-Z', 'a.py']).undecidable).toBe(true)
    expect(pythonArgs(['--', '-a.py']).script).toBe('-a.py')
  })
})
