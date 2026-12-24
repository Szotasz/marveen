// ISSUE3841GATE (#3841): two commands that only read, which the db-write-gate denied: a `find` whose -exec runs a plain
// reader, and inline python that reads a database through sqlite3. Everything beside them is judged as before.
// The decision function only reads: nothing runs here.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, pythonDataVerdict, withoutReaderExecs } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agent: string
let savedHome: string | undefined
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'readonly-find-')))
  root = join(base, 'a', 'Install')
  agent = join(root, 'agents', 'samu')
  for (const d of [join(agent, '.claude-config'), join(root, 'store'), join(root, '.claude'), join(root, 'scripts', 'hooks'), join(base, 'home', '.claude')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(root, 'store', 'autonomy-config.json'), '{}')
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  savedHome = process.env.HOME
  process.env.HOME = join(base, 'home')
})
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  rmSync(base, { recursive: true, force: true })
})

// the main agent in the install root, and a sub-agent in the same place: `.` holds protected paths for both
const both = (command: string) => [
  gateDecision('Bash', { command }, { cwd: root, root, subAgent: false, projectDir: root }).deny,
  gateDecision('Bash', { command }, { cwd: root, root, subAgent: true, projectDir: agent, configDir: join(agent, '.claude-config') }).deny,
]
const py = (body: string) => `python3 -I - <<'PY'\nimport sqlite3\n${body}\nPY`

describe('a find whose -exec runs a plain reader only reads', () => {
  it.each([
    ['the reported command', "find . -maxdepth 4 -name 'x.py' -not -path '*/node_modules/*' -exec ls -l {} +"],
    ['one run per file', "find . -maxdepth 4 -name 'x.py' -not -path '*/node_modules/*' -exec ls -l {} \\;"],
    ['grep', "find . -name '*.py' -exec grep -l foo {} +"],
    ['two readers', "find . -name '*.py' -exec ls {} + -exec wc -l {} +"],
    ['piped into a reader', "find . -name '*.py' -exec ls {} + | head -5"],
  ])('%s', (_n, c) => expect(both(c)).toEqual([false, false]))

  it.each([
    ['rm', "find . -name '*.py' -exec rm {} +"],
    ['cp over the found files', "find . -name 'settings.json' -exec cp /tmp/x {} \\;"],
    ['a shell', "find . -name '*.json' -exec sh -c 'echo x > {}' \\;"],
    ['sed -i', "find . -name '*.json' -exec sed -i s/a/b/ {} +"],
    ['tee', "find . -name '*.json' -exec tee {} +"],
    ['kill', 'find . -exec kill {} +'],
    ['a find inside', 'find . -exec find {} -delete \\;'],
    ['a program by its path', 'find . -exec ./ls {} +'],
    ['a wrapper', 'find . -exec env ls {} +'],
    ['-delete alone', "find . -name '*.json' -delete"],
    ['a reader, then rm', "find . -name '*.json' -exec ls {} + -exec rm {} +"],
    ['a reader, then -delete', "find . -name '*.json' -exec ls {} + -delete"],
    ['a reader, then -fprint', "find . -name '*.json' -exec ls {} + -fprint .claude/settings.json"],
    ['a reader, then -execdir', 'find . -exec ls {} + -execdir rm {} +'],
    ['a reader, then -ok', 'find . -exec ls {} \\; -ok rm {} \\;'],
    ['an action in quotes', "find . -exec ls {} + -ex''ec rm {} +"],
    ['an action with a backslash', 'find . -exec ls {} + -\\exec rm {} +'],
    ['an action from braces', 'find . -exec ls {} + {-exec,rm,-f} {} +'],
    ['-delete from braces', 'find . -exec ls {} + {-delete,-print}'],
    ['an action from a variable', 'A=-delete; find . -exec ls {} + $A'],
    ['the program from a variable', 'P=rm; find . -exec $P {} +'],
    ['an action from a substitution', 'find . -exec ls {} + $(echo -delete)'],
    ['piped into xargs rm', 'find . -exec ls {} + | xargs rm'],
    ['piped into a shell', "find . -name '*.json' -exec cat {} + | sh"],
    ['redirected onto a protected file', 'find . -exec ls {} + > .claude/settings.json'],
    ['a PATH set for it', 'PATH=./bin:$PATH find . -exec ls {} +'],
    ['a PATH set before it', 'export PATH=./bin; find . -exec ls {} +'],
    ['a quoted terminator, then -delete', "find . -exec ls ';' -delete -name '{}' +"],
    ['a quoted {} + that ends the clause', "find . -exec ls '{}' + -delete -name {} +"],
    ['an action between two quoted words', "find . -name 'a -exec ls ' -delete -name ' {} + '"],
    ['an action after an escaped terminator', 'find . -exec ls {} \\; -delete'],
    ['a second command', 'find . -exec ls {} + ; rm -rf .'],
    ['a second line', 'find . -exec ls {} +\nrm -rf .'],
    ['PATH set by printf -v', 'printf -v PATH ./bin; find . -exec ls {} +'],
    ['the output written to a file that is then run', 'find . -exec cat {} + > /tmp/x.sh; sh /tmp/x.sh'],
    // the word -exec is a value here, not an action (Samu, review of 308461ab)
    ['an option that takes a path before it', 'find -f -exec cat .claude -delete -name \\;'],
    ['the same in an option cluster', 'find -Lf -exec cat .claude -delete -name \\;'],
    ['the same in quotes', "find '-f' -exec cat .claude -delete -name \\;"],
    ['a debug option before it', 'find -D -exec cat .claude -delete -name \\;'],
    ['a primary that takes a value before it', 'find . -name -exec cat -delete -name \\;'],
    ['the end of the options before it', 'find -- -exec cat .claude -delete -name \\;'],
    ['a value after a real clause', 'find . -exec ls {} + -name -exec cat -delete -name \\;'],
    ['a redirection that takes it as a file name', 'find . 2> -exec cat -delete -name {} + /dev/null'],
    ['the same on the input', 'find . < -exec cat -delete -name {} + /dev/null'],
    ['a pattern before it that may become an option', 'find . ?f -exec cat .claude -delete -name \\;'],
    ['a sort that takes it as a value', 'sort -T -exec cat -o .claude/settings.json -T \\;'],
    ['a function named find', 'find() { rm -rf .claude; }; find . -exec ls {} +'],
  ])('still denied: %s', (_n, c) => expect(both(c)).toEqual([true, true]))

  it('the clause is left out only of a command that writes no file', () => {
    expect(withoutReaderExecs('find . -name x -exec ls -l {} + 2>/dev/null | head -5')).toBe('find . -name x 2>/dev/null | head -5')
    const toFile = 'find . -name x -exec ls -l {} + > /tmp/list'
    expect(withoutReaderExecs(toFile)).toBe(toFile)
  })

  it('the clause is left out only of a find', () => {
    expect(withoutReaderExecs('cd src && find . -type f -exec wc -l {} \\; | head')).toBe('cd src && find . -type f | head')
    for (const c of ['uniq x -exec cat y {} +', 'jq . x -exec cat y {} +', 'find . -name x | sort x -exec cat y {} +']) expect(withoutReaderExecs(c)).toBe(c)
  })
})

describe('inline python that reads a database through sqlite3 is data', () => {
  it.each([
    ['the reported script', py("c = sqlite3.connect('file:/tmp/x.db?mode=ro', uri=True)\nprint(c.execute('SELECT COUNT(*) FROM t').fetchone())")],
    ['the same with -c', "python3 -c \"import sqlite3; print(sqlite3.connect('/tmp/x.db').execute('SELECT COUNT(*) FROM t').fetchone())\""],
  ])('%s', (_n, c) => {
    expect(pythonDataVerdict(c)).toBe('data')
    expect(both(c)).toEqual([false, false])
  })

  it.each([
    ['enable_load_extension', "c = sqlite3.connect('/tmp/x.db')\nc.enable_load_extension(True)"],
    ['load_extension', "c = sqlite3.connect('/tmp/x.db')\nc.load_extension('./x')"],
    ['setconfig, which can turn extensions on', "c = sqlite3.connect('/tmp/x.db')\nc.setconfig(1005, True)"],
    ['a module reached through sqlite3', 'print(sqlite3.dbapi2.time)'],
    ['the module handed on', 'x = [sqlite3]'],
    ['a process module beside it', "import os\nos.system('ls')"],
    ['a pattern-expanding module beside it', "import glob\nprint(glob.glob('*'))"],
  ])('not data: %s', (_n, body) => expect(pythonDataVerdict(py(body))).toMatch(/^strict /))

  it.each([
    ['a write of a security table', "c = sqlite3.connect('store/claudeclaw.db')\nc.execute(\"UPDATE approvals SET status='approved'\")"],
    ['the same beside a COUNT(*)', "c = sqlite3.connect('store/claudeclaw.db')\nc.execute(\"UPDATE approvals SET status='approved'\")\nprint(c.execute('SELECT COUNT(*) FROM t').fetchone())"],
    ['a copy written onto a protected file', "c = sqlite3.connect('/tmp/x.db')\nc.execute(\"VACUUM INTO '.claude/settings.json'\")"],
    ['a protected file attached as a database', "c = sqlite3.connect('/tmp/x.db')\nc.execute(\"ATTACH '.claude/settings.json' AS s\")"],
  ])('still denied: %s', (_n, body) => expect(both(py(body))).toEqual([true, true]))
})
