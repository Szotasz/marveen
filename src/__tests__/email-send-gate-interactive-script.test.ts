import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, scriptRunSends } from '../../scripts/email-send-gate.mjs'

// NODEOPTSCRIPT (-i): -e / --eval / -p / --print normally make node, nodejs, tsx and ts-node evaluate the code and
// leave the script word as a plain argument. With -i / --interactive among the runtime's own options (before `--`,
// in any order) they run the first script word instead, and the code is ignored. Measured on node 22.22.2 with a
// marker script (`node -i -e 1 marker.mjs` prints the marker, `node -e 1 marker.mjs` does not) and in ts-node
// 10.9.2 (bin.js: interactive wins over eval). The judges stopped at the code option, so such a run was never read.
// Both twins (scriptRunSends here, script_run_sends in outgoing-copy-gate.py) run the same corpus below.

const GRAPH_SEND = "await fetch('https://graph.microsoft.com/v1.0/me/sendMail', { method: 'POST' })\n"
const cwd = (() => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'interactive-script-gate-')))
  const files: Record<string, string> = {
    'graph-send.mjs': GRAPH_SEND,
    'harmless.mjs': "console.log('hello')\n",
    'preload-send.mjs': GRAPH_SEND,
    'gm/graph.microsoft.com/v1.0/me/sendMail': "console.log('hello')\n",
  }
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), body)
  }
  return dir
})()

// [command, sends]
const CORPUS: Array<[string, boolean]> = [
  // positive and negative controls, unchanged by this fix
  ['node graph-send.mjs', true],
  ['node harmless.mjs', false],
  ['node -e "console.log(1)" graph-send.mjs', false],
  ['ts-node -e "console.log(1)" graph-send.mjs', false],
  ['ts-node -p -e "console.log(1)" graph-send.mjs', false],
  ['ts-node --print --eval "console.log(1)" graph-send.mjs', false],
  ['tsx -e "1" graph-send.mjs', false],
  ['node -e "1" -- graph-send.mjs', false],
  // ts-node: -i / --interactive before `--` runs the script, not the code
  ['ts-node -i -pe "1" graph-send.mjs', true],
  ['ts-node -pe "1" -i graph-send.mjs', true],
  ['npx ts-node -i -pe "1" graph-send.mjs', true],
  ['ts-node -i -e "1" graph-send.mjs', true],
  ['ts-node --interactive --eval=1 graph-send.mjs', true],
  ['ts-node -e "1" -i graph-send.mjs', true],
  ['ts-node -pie "1" graph-send.mjs', true],
  ['ts-node -ip -e "1" graph-send.mjs', true],
  ['ts-node -i -e "1" harmless.mjs', false],
  ['ts-node -i -e "1" harmless.mjs graph-send.mjs', false],
  ['ts-node -e "1" -- graph-send.mjs -i', false],
  // node / nodejs / tsx: the same
  ['node -i -e "1" graph-send.mjs', true],
  ['node -e "1" -i graph-send.mjs', true],
  ['node --interactive --eval "1" graph-send.mjs', true],
  ['node --interactive --eval=1 graph-send.mjs', true],
  ['node -i -p 1 graph-send.mjs', true],
  ['node -i -pe 1 graph-send.mjs', true],
  ['node -i --print 1 graph-send.mjs', true],
  ['node -i -e "1" -- graph-send.mjs', true],
  ['nodejs -i -e "1" graph-send.mjs', true],
  ['tsx -i -e "1" graph-send.mjs', true],
  ['tsx -e "1" -i graph-send.mjs', true],
  ['tsx -i -e "1" -- graph-send.mjs', true],
  ['tsx -i -p 1 graph-send.mjs', true],
  ['npx tsx -i -e "1" graph-send.mjs', true],
  // node's `--print <arg>` alias takes the next word only if it does not start with '-'; before an option -p is a
  // plain flag (measured: the script or the '=' preload runs; with -c / --check nothing runs)
  ['node -i -p -e "1" graph-send.mjs', true],
  ['node -i --print --eval "1" graph-send.mjs', true],
  ['nodejs -i -p -e "1" graph-send.mjs', true],
  ['tsx -i -p -e "1" graph-send.mjs', true],
  ['npx node -i -p -e "1" graph-send.mjs', true],
  ['node -i -p --import=./preload-send.mjs harmless.mjs', true],
  ['node -i -p -c graph-send.mjs', false],
  ['node -i -p --check graph-send.mjs', false],
  // -p takes the next word as its code only when that word is no option (measured): the code word is no script
  ['node -i -p --no-warnings graph-send.mjs', true],
  ['node -p 1 -i graph-send.mjs', true],
  ['node -p -i graph-send.mjs', true],
  ['node -i -p graph-send.mjs', false],
  ['node -i -p - graph-send.mjs', false],
  // without -i the same holds: a bare -p / --print (an option or `--` follows it) has no code of its own, and node,
  // nodejs and tsx run the first script word as a script, never as code (measured); -p <code> runs only the code, a
  // preload after it still loads, -c / --check run nothing
  ['node -p --no-warnings graph-send.mjs', true],
  ['node --print --no-warnings graph-send.mjs', true],
  ['node -p -- graph-send.mjs', true],
  ['node --print -- graph-send.mjs', true],
  ['node -p --no-warnings -- graph-send.mjs', true],
  ['node --print -r ./harmless.mjs graph-send.mjs', true],
  ['node -p -r ./preload-send.mjs harmless.mjs', true],
  ['nodejs -p --no-warnings graph-send.mjs', true],
  ['tsx -p --no-warnings graph-send.mjs', true],
  ['tsx --print -- graph-send.mjs', true],
  ['npx node -p --no-warnings graph-send.mjs', true],
  ['npx tsx -p --no-warnings graph-send.mjs', true],
  // that first word is judged as code as well, as before: a word the code judge calls a send stays one, whether no
  // such file exists (node then runs nothing, measured) or a harmless one does
  ['node -p --no-warnings graph.microsoft.com/v1.0/me/sendMail', true],
  ['node -p --no-warnings gm/graph.microsoft.com/v1.0/me/sendMail', true],
  ['node gm/graph.microsoft.com/v1.0/me/sendMail', false],
  ['node -p 1 -r ./preload-send.mjs harmless.mjs', true],
  ['node -p --no-warnings harmless.mjs', false],
  ['node -p 1 graph-send.mjs', false],
  ['node --print 1 graph-send.mjs', false],
  ['node -p -c graph-send.mjs', false],
  ['node -p --check graph-send.mjs', false],
  // node and nodejs drop the value of --print=<value> and then read it as a bare --print (measured on node 22.22.2):
  // the next word is its code unless it is an option, otherwise the first script word runs as a script; with -i the
  // script word after that code runs. tsx takes the value as its code and runs neither (measured, tsx 4.21.0)
  ['node --print=1 graph.microsoft.com/v1.0/me/sendMail', true],
  ['node --print= graph.microsoft.com/v1.0/me/sendMail', true],
  ['node --print=1 --no-warnings graph-send.mjs', true],
  ['node --print=1 -- graph-send.mjs', true],
  ['nodejs --print=1 --no-warnings graph-send.mjs', true],
  ['nodejs --print=1 -- graph-send.mjs', true],
  ['nodejs --print=1 graph.microsoft.com/v1.0/me/sendMail', true],
  ['nodejs -i --print=1 harmless.mjs graph-send.mjs', true],
  ['npx node --print=1 --no-warnings graph-send.mjs', true],
  ['node --print=1 -r ./preload-send.mjs harmless.mjs', true],
  ['node -i --print=1 harmless.mjs graph-send.mjs', true],
  ['node --interactive --print=1 harmless.mjs graph-send.mjs', true],
  ['node -i --print=1 graph.microsoft.com/v1.0/me/sendMail', true],
  ['node --print=1 -i graph-send.mjs', true],
  ['node -i --print=1 -- graph-send.mjs', true],
  ['npx node --print=1 graph.microsoft.com/v1.0/me/sendMail', true],
  ['npx node -i --print=1 harmless.mjs graph-send.mjs', true],
  ['node --print=1 -e graph.microsoft.com/v1.0/me/sendMail harmless.mjs', true],
  ['tsx --print=graph.microsoft.com/v1.0/me/sendMail harmless.mjs', true],
  // judged as before as well (the older reading: the value is the code and the next word ends the options), so no
  // verdict gets laxer: with -i that word stays a script word, though node runs it as code, also when an option
  // after it would stop node's own reading
  ['node -i --print=1 graph-send.mjs', true],
  ['node -i --print=1 graph-send.mjs -c', true],
  ['node -i --print=1 graph-send.mjs --check', true],
  ['node --test -i --print=1 harmless.mjs --title graph-send.mjs', true],
  // the two readings disagree on test mode (it changes how a script word is judged): undecidable, denied, though node
  // runs nothing here (measured)
  ['node --print=1 harmless.mjs --test graph-send.mjs', true],
  ['node --print=1 graph-send.mjs', false],
  ['node --print=1 harmless.mjs graph-send.mjs', false],
  ['node --print=1 --no-warnings harmless.mjs', false],
  ['node --print=1 -c graph-send.mjs', false],
  ['tsx --print=1 graph-send.mjs', false],
  ['tsx --print=1 -- graph-send.mjs', false],
  // only the first script word runs; -c / --check still run no script; bun runs the code; after `--` an -i is the
  // script's argument (all measured)
  ['node -i -e "1" harmless.mjs graph-send.mjs', false],
  ['node -i -c graph-send.mjs', false],
  ['node -i --check graph-send.mjs', false],
  ['node -i -c harmless.mjs graph-send.mjs', false],
  ['node -i --check harmless.mjs graph-send.mjs', false],
  ['node -e "1" -- graph-send.mjs -i', false],
  ['bun -i -e "1" graph-send.mjs', false],
]

// rows denied by the code verdict, not by a script read (no such file exists)
const CODE_SENDS = new Set(['node -p --no-warnings graph.microsoft.com/v1.0/me/sendMail',
  'node -p --no-warnings gm/graph.microsoft.com/v1.0/me/sendMail', 'node --print=1 graph.microsoft.com/v1.0/me/sendMail',
  'node --print= graph.microsoft.com/v1.0/me/sendMail', 'node -i --print=1 graph.microsoft.com/v1.0/me/sendMail',
  'npx node --print=1 graph.microsoft.com/v1.0/me/sendMail', 'node --print=1 -e graph.microsoft.com/v1.0/me/sendMail harmless.mjs',
  'nodejs --print=1 graph.microsoft.com/v1.0/me/sendMail', 'tsx --print=graph.microsoft.com/v1.0/me/sendMail harmless.mjs'])

function pyScriptRunSends(cmds: string[]): boolean[] {
  const gate = join(__dirname, '..', '..', 'scripts', 'hooks', 'outgoing-copy-gate.py')
  const out = execFileSync('python3', ['-I', '-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gate", sys.argv[1])
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
print(json.dumps([bool(g.script_run_sends(c, sys.argv[2])) for c in json.loads(sys.argv[3])]))
`, gate, cwd, JSON.stringify(cmds)], { encoding: 'utf-8' })
  return JSON.parse(out.trim())
}

describe('-i / --interactive runs the script, not the code (NODEOPTSCRIPT)', () => {
  it('the JS judge reads the script behind -i', () => {
    for (const [cmd, sends] of CORPUS) expect(scriptRunSends(cmd, cwd), cmd).toBe(sends)
  })
  it('the py twin agrees on the same corpus', () => {
    const got = pyScriptRunSends(CORPUS.map(([cmd]) => cmd))
    CORPUS.forEach(([cmd, sends], i) => expect(got[i], cmd).toBe(sends))
  })
  it('the gate denies the run as a script-send', () => {
    for (const [cmd] of CORPUS.filter(([, s]) => s)) {
      const want = CODE_SENDS.has(cmd) ? { deny: true } : { deny: true, kind: 'script-send' }
      expect(gateDecision('Bash', { command: cmd }, null, cwd), cmd).toMatchObject(want)
    }
    expect(gateDecision('Bash', { command: 'node -i -e "1" harmless.mjs' }, null, cwd)).toEqual({ deny: false })
  })
})
