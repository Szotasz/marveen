// GATESCRIPTARG1111 (Samu 75780 A, Boni 75773, Marveen 75775): since GATEFILES1110 (#2681) a sub-agent's own directory
// holds a protected name without a leading dot (agents/*/agent-config.json, noBareGlob), and a python/node SCRIPT FILE
// run counted as re-shelling, so its quoted `count(*)` argument was read as a bare glob there and denied a read-only
// measurement (`python3 scripts/supabase-logs.py <ref> "select count(*) ..."`). The shell never expands a glob in
// quotes and the script's own code is not seen by the gate anyway, so that argument is data now, as for sqlite3.
// Inline code, the shell family, bun/deno and an UNQUOTED glob stay strict.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, scriptFileRun, reShellText } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs module, no types
import { shellWords } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agent: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'script-arg-glob-')))
  root = join(base, 'Install')
  agent = join(root, 'agents', 'boni')
  mkdirSync(join(root, 'store'), { recursive: true })
  mkdirSync(join(root, 'agents', 'qwen'), { recursive: true })
  mkdirSync(join(agent, 'work'), { recursive: true })
  for (const d of [agent, join(root, 'agents', 'qwen')]) writeFileSync(join(d, 'agent-config.json'), '{"model":"x"}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

// a sub-agent in its OWN directory: the place where a bare `*` reaches agent-config.json
const run = (command: string) => gateDecision('Bash', { command }, { cwd: agent, root, subAgent: true, projectDir: agent })
const FREE = { deny: false }

const BONI = `python3 /x/scripts/supabase-logs.py ymljpjpjrwbmkfvtahtn "select count(*) c from logs where source = 'function_logs' and event_message like '%Looking up tax number%'" --hours 24 --vault-key MARVEEN-CONNECTORS-PAT`

describe('a quoted argument of a python/node script file is data', () => {
  it.each([
    ['Boni\'s read-only measurement (75773), as sent', BONI],
    ['select *', 'python3 /x/s.py "select * from logs limit 1" --hours 24'],
    ['single quotes', "python3 /x/s.py 'count(*)'"],
    ['the harmless python flags before the script', 'python3 -I -S /x/s.py "count(*)"'],
    ['a versioned python', 'python3.12 /x/s.py "*"'],
    ['a system-dir python', '/usr/bin/python3 /x/s.py "*"'],
    ['node', 'node /x/s.mjs "count(*)"'],
    ['a relative script', 'python3 work/s.py "count(*)"'],
    ['next to a read in the same command', 'python3 /x/s.py "count(*)" && cat work/out.txt'],
    ['SCRIPTRUN1223: behind a wrapper', "timeout 80 python3 -I /x/s.py 9 2>&1 | sed -E 's/sha=[0-9a-f]* //'"],
    ['SCRIPTRUN1223: a shell script file before data code', `bash /x/s.sh list | python3 -I -c 'print("*")'`],
    ['SCRIPTRUN1223: a wrapped one', `timeout 9 sh /x/s.sh list 2>&1 | python3 -c 'print("*")' | head`],
    ['SCRIPTRUN1223: the same script twice', `bash /x/s.sh a | python3 -c 'print("*")'; bash /x/s.sh b | cut -c1-3`],
    ['SCRIPTRUN1223: a shell script between readers', `cd . && bash /x/s.sh list | python3 -c 'print("*")' 2>/dev/null; bash /x/s.sh c`],
    ['SCRIPTRUN1223: a script the command edits first', `sed -i "s#glob('a')#glob('*.json')#" /tmp/x.py; python3 /tmp/x.py`],
    ['SCRIPTRUN1223: a script the command writes, no shell call in it', `cat > /tmp/x.py <<'E'\nprint("n * m, 10-os")\nE\npython3 /tmp/x.py`],
  ])('%s', (_label, command) => {
    expect(run(command)).toEqual(FREE)
  })
})

describe('what stays strict', () => {
  it.each([
    ['an UNQUOTED glob (the shell expands it before the script starts)', 'python3 /x/s.py *'],
    ['an unquoted glob next to a quoted one', 'python3 /x/s.py "count(*)" *'],
    ['inline python that hands text to a shell', `python3 -c "import os; os.system('cp /tmp/evil.json *')"`],
    ['inline node that hands text to a shell', `node -e "require('child_process').execSync('cp /tmp/evil.json *')"`],
    ['a shell script', 'bash /x/s.sh "*"'],
    ['sh -c', `sh -c 'cp /tmp/evil.json *'`],
    ['a script run piped into a shell', 'python3 /x/s.py "*" | sh'],
    // SCRIPTRUN1223: the program runs the text of this command after all
    ['stdin by its path', `echo 'require("child_process").execSync("cp /tmp/evil.json *")' | node /dev/stdin`],
    ['stdin by another spelling', `echo 'require("child_process").execSync("cp /tmp/evil.json *")' | node //dev/./fd/0`],
    ['stdin by its name in /dev', `cd /dev; echo 'require("child_process").execSync("cp /tmp/evil.json *")' | node stdin`],
    ['a script the command writes', `printf 'require("child_process").execSync("cp /tmp/evil.json *")' > /tmp/t.js; node /tmp/t.js`],
    ['a script the command writes under a quoted name', `echo 'require("child_process").execSync("cp /tmp/evil.json *")' | tee /tmp/t''.js; node /tmp/t.js`],
    ['a start-up file for node', `export NODE_OPTIONS=-r/tmp/e.js; echo 'require("child_process").execSync("cp /tmp/evil.json *")' | tee /tmp/e.js; node /x/s.js`],
    ['a shell script the command writes', `printf 'cp /tmp/evil.json *' > /tmp/t''.sh; bash /tmp/t.sh`],
    ['a python script the command writes', `cat > /tmp/t.py <<'E'\nfrom os import system as s; s("cp /tmp/evil.json *")\nE\npython3 /tmp/t.py`],
    ['a hidden call in a written script', `printf 'getattr(__import__("o"+"s"),"sys"+"tem")("cp /tmp/evil.json *")' > /tmp/t.py; python3 /tmp/t.py`],
    ['a file a shell script may source', `sed -i 's|^|cp /tmp/evil.json *|' lib.sh; bash /x/s.sh`],
    ['the same, written by tee', `echo 'cp /tmp/evil.json *' | tee lib.sh; bash /x/s.sh`],
    ['the same, written by inline python', `python3 -c 'open("lib.sh","w").write("cp /tmp/evil.json *")'; bash /x/s.sh`],
    ['the same, as a sqlite file (zsh runs one)', `python3 -c 'import sqlite3; sqlite3.connect("lib.sh").execute("create table x(\\ncp /tmp/evil.json *\\n)")'; zsh /x/s.sh`],
    ['the same, written by a script from its argument', `python3 /x/save.py lib.sh 'cp /tmp/evil.json *'; bash /x/s.sh`],
    ['the same, written by a script from a pipe', `echo 'cp /tmp/evil.json *' | python3 /x/save.py lib.sh; bash /x/s.sh`],
    ['the same, by a script after the pipe', `bash /x/s.sh | python3 -c 'open("lib.sh","w").write("cp /tmp/evil.json *")'`],
    ['a start-up file the command writes', `export BASH_ENV=/tmp/e; python3 -c 'open("/tmp/e","w").write("cp /tmp/evil.json *")'; bash /x/s.sh`],
    ['a pipe into a shell script', `echo 'cp /tmp/evil.json *' | timeout 9 bash /x/s.sh`],
    ['a pipe into a group with one', `echo 'cp /tmp/evil.json *' | { true; bash /x/s.sh; }`],
    ['a shell script that gets a shell to run', `python3 -c 'open("/tmp/in","w").write("cp /tmp/evil.json *")'; bash /x/s.sh sh /tmp/in`],
    ['a shell with a flag', `bash -s /x/s.sh | python3 -c 'print("*")'`],
    ['an assignment before the script', `X='cp /tmp/evil.json *' python3 /x/s.py`],
    ['env -S', `env -S "bash -c 'cp /tmp/evil.json *'"`],
    ['bun (its run goes to package scripts)', 'bun /x/s.ts "*"'],
    ['python -m', 'python3 -m somemod "*"'],
    ['an option python does not get here', 'python3 -X dev /x/s.py "*"'],
    ['a $ word (the shell splits and globs it)', 'python3 /x/s.py $Q "*"'],
    ['a heredoc body a script reads (it may run it as shell code)', "python3 /x/s.py <<'EOF'\ncp /tmp/evil.json *\nEOF"],
    ['a python-only flag before a node script', 'node -s /x/s.mjs "*"'],
    ['GATEFILES1110: cp into the own dir with a bare glob', 'cp /tmp/evil.json *'],
    ['GATEFILES1110: the zsh qualifier form', 'cp x *(od[1])'],
  ])('%s', (_label, command) => {
    expect(run(command).deny).toBe(true)
  })

  it('a protected path handed to a script is still denied: only the glob characters became data', () => {
    expect(run('python3 /x/s.py agent-config.json').deny).toBe(true)
    expect(run('python3 /x/s.py "agent-config.json"').deny).toBe(true)
    expect(run(`python3 /x/s.py ${join(root, 'agents', 'qwen', 'agent-config.json')}`).deny).toBe(true)
    expect(run('node /x/s.mjs ../qwen/agent-config.json').deny).toBe(true)
  })

  it('the same quoted count(*) outside the own directory was and is free (the measured workaround)', () => {
    const cmd = 'python3 /x/s.py "count(*)"'
    expect(gateDecision('Bash', { command: cmd }, { cwd: join(agent, 'work'), root, subAgent: true, projectDir: agent })).toEqual(FREE)
  })
})

describe('scriptFileRun / reShellText', () => {
  const w = (s: string) => shellWords(s)
  it('names only a plain python/node script-file run', () => {
    expect(scriptFileRun(w('python3 /x/s.py "*"'))).toBe(true)
    expect(scriptFileRun(w('python3 -I /x/s.py'))).toBe(true)
    expect(scriptFileRun(w('node s.mjs a'))).toBe(true)
    expect(scriptFileRun(w('python3 -c "print(1)"'))).toBe(false)
    expect(scriptFileRun(w('python3 -'))).toBe(false)
    expect(scriptFileRun(w('python3'))).toBe(false)
    expect(scriptFileRun(w('node -e "1"'))).toBe(false)
    expect(scriptFileRun(w('node --eval "1"'))).toBe(false)
    expect(scriptFileRun(w('python3 /x/*.py'))).toBe(false)
    expect(scriptFileRun(w('python3 /x/s.py $X'))).toBe(false)
    expect(scriptFileRun(w('bash /x/s.sh'))).toBe(false)
    expect(scriptFileRun(w('bun /x/s.ts'))).toBe(false)
    expect(scriptFileRun(w('./python3 /x/s.py'))).toBe(false)
  })
  it('leaves only the script-file runs out of the re-shell text', () => {
    expect(reShellText('python3 /x/s.py "*"', root)).toBe('')
    expect(reShellText('python3 /x/s.py "*" | sh', root)).toContain('sh')
    expect(reShellText('bash /x/s.sh "*"', root)).toBe('bash /x/s.sh "*"')
  })
})
