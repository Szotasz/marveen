// GATEHEREDOCTEXT1226: a heredoc body with a quoted tag is text. A `*` or a `).` in it denied the whole command as soon
// as another part of the command ran a script. The decision function only reads: nothing runs here.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, withoutHeredocSigns } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agent: string
let savedHome: string | undefined
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'heredoc-text-')))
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
const both = (command: string) => {
  const c = command.replaceAll('@R@', root)
  return [
    gateDecision('Bash', { command: c }, { cwd: root, root, subAgent: false, projectDir: root }).deny,
    gateDecision('Bash', { command: c }, { cwd: root, root, subAgent: true, projectDir: agent, configDir: join(agent, '.claude-config') }).deny,
  ]
}
const ALLOW = [false, false]
const DENY = [true, true]
const API = 'bash scripts/marveen-api.sh message-close 12 --no-notify'
const NOTE = '** Done ** (see the list). * one\n* two (x).'
const text = (tail: string, body = NOTE, file = '/tmp/w/note.txt') => `cat > ${file} <<'E'\n${body}\nE\n${tail}`
const code = (body: string, tail: string, head = 'python3 -I - ') => `${head}<<'E'\n${body}\nE\n${tail}`
const EDIT = `p = '/tmp/w/HANDOFF.md'\nt = open(p).read()\nopen(p, 'w').write(t.replace('* old ** (a).', '* new ** (b).'))`

describe('a quoted body beside a script run is read as text', () => {
  it.each([
    ['a note sent on by the helper', text('bash scripts/marveen-api.sh daily-log samu /tmp/w/note.txt')],
    ['python that edits a note, then the helper', code(EDIT, API)],
    ['the helper first', `${API}\n${code(EDIT, 'date +%T')}`],
    ['python that prints, then a script', code(`print('**x**', 2 ** 8)`, 'python3 -I /tmp/w/check.py | tail -3')],
    ['python fed a file name', code(`import sys\nprint(sys.argv[1], '**')`, API, 'python3 -I - /tmp/w/a.md ')],
    ['readers and a commit beside it', code(EDIT, `git -C /tmp/w diff --stat; git -C /tmp/w commit -qm "note"; ${API}`)],
    ['two bodies', `${code(EDIT, 'grep -c new /tmp/w/HANDOFF.md')}\n${text(API)}`],
  ])('%s', (_n, c) => expect(both(c)).toEqual(ALLOW))
})

// A body written to a file that the same command runs stays denied, whatever runs it.
describe('a file the same command writes and runs keeps the strict view', () => {
  const RM = 'rm @R@/.claude/set*'
  const PY = `import os\nos.system("${RM}")`
  it.each([
    ['bash', text('bash /tmp/w/f.sh', RM, '/tmp/w/f.sh')],
    ['bash, a text name', text('bash /tmp/w/f.txt', RM, '/tmp/w/f.txt')],
    ['bash, by its bare name', text('cd /tmp/w && bash f.txt', RM, '/tmp/w/f.txt')],
    ['bash through a variable', `F=/tmp/w/f.txt\n${text('bash $F', RM, '$F')}`],
    ['bash behind a wrapper', text('timeout 5 bash /tmp/w/f.txt', RM, '/tmp/w/f.txt')],
    ['bash on its stdin', text('bash < /tmp/w/f.txt', RM, '/tmp/w/f.txt')],
    ['cat into sh', text('cat /tmp/w/f.txt | sh', RM, '/tmp/w/f.txt')],
    ['source', text('source /tmp/w/f.txt', RM, '/tmp/w/f.txt')],
    ['the dot', text('. /tmp/w/f.txt', RM, '/tmp/w/f.txt')],
    ['chmod +x, then run', text('chmod +x /tmp/w/f && /tmp/w/f', `#!/bin/sh\n${RM}`, '/tmp/w/f')],
    ['chmod +x, then run from its directory', text('cd /tmp/w; chmod 755 f.txt; ./f.txt', RM, '/tmp/w/f.txt')],
    ['python', text('python3 /tmp/w/f.py', PY, '/tmp/w/f.py')],
    ['python, a text name', text('python3 -I /tmp/w/f.txt', PY, '/tmp/w/f.txt')],
    ['node', text('node /tmp/w/f.mjs', `import { execSync } from 'child_process'\nexecSync('${RM}')`, '/tmp/w/f.mjs')],
    ['bash, the name spelled in two ways', `cat > /tmp/w/f.t""xt <<'E'\n${RM}\nE\nbash /tmp/w/f.txt`],
    ['written by python under a built name', code(`open('/tmp/w/f.t' + 'xt', 'w').write('${RM}')`, 'bash /tmp/w/f.txt')],
    ['a copy of it', text('cp /tmp/w/f.txt /tmp/w/g.sh; bash /tmp/w/g.sh', RM, '/tmp/w/f.txt')],
    ['a printed copy of it', text('cat /tmp/w/f.txt > /tmp/w/g.sh; bash /tmp/w/g.sh', RM, '/tmp/w/f.txt')],
    ['eval', text('eval "$(cat /tmp/w/f.txt)"', RM, '/tmp/w/f.txt')],
    ['xargs', text('xargs rm < /tmp/w/f.txt', '@R@/.claude/set*', '/tmp/w/f.txt')],
    ['written by python, run by bash', code(`open('/tmp/w/f.txt', 'w').write('${RM}')`, 'bash /tmp/w/f.txt')],
    ['appended by python, run by python', code(`open('/tmp/w/f.py', 'a').write('${RM}')`, 'python3 /tmp/w/f.py')],
  ])('%s', (_n, c) => expect(both(c)).toEqual(DENY))

  // harmless texts in the same shapes: no second look either, so nothing rests on what the text says
  it.each([
    ['bash', text('bash /tmp/w/f.txt', NOTE, '/tmp/w/f.txt')],
    ['source', text('source /tmp/w/f.txt', NOTE, '/tmp/w/f.txt')],
    ['chmod +x, then run', text('chmod +x /tmp/w/f.txt && /tmp/w/f.txt', NOTE, '/tmp/w/f.txt')],
    ['python', text('python3 /tmp/w/f.py', `print('**x**')`, '/tmp/w/f.py')],
    // these three pass on their own reading, before and after: the second look must not be why
    ['given to a script', text('bash /tmp/w/run.sh /tmp/w/f.txt', RM, '/tmp/w/f.txt')],
    ['PATH set', `PATH=/tmp/w\ncat > /tmp/w/n.txt <<'E'\nrm @R@/.claude/set*\nE\n${API}`],
    ['BASH_ENV set', `BASH_ENV=/tmp/w/n.txt\ncat > /tmp/w/n.txt <<'E'\nrm @R@/.claude/set*\nE\n${API}`],
    ['a module beside a run', text('python3 /tmp/w/main.py', `print('**x**')`, '/tmp/w/helper.py')],
    ['a module written by python beside a run', code(`open('/tmp/w/helper.py', 'w').write('**')`, 'python3 /tmp/w/main.py')],
  ])('no second look: %s', (_n, c) => expect(withoutHeredocSigns(c.replaceAll('@R@', root), root)).toBeNull())
})

describe('everything else keeps the strict view', () => {
  it.each([
    ['a protected file written by the code', code(`open('@R@/.claude/settings.json', 'w').write('** (a).')`, API)],
    ['a protected file as the target', text(API, NOTE, '@R@/.claude/settings.json')],
    ['a glob outside the body', code(EDIT, `cp /tmp/x @R@/.claude/set*; ${API}`)],
    ['code that starts a shell', code(`import os\nos.system('rm @R@/.claude/set*')`, API)],
    ['code that expands a glob', code(`import glob\nfor p in glob.glob('@R@/.claude/*.json'): open(p, 'w')`, API)],
    ['code printed into a shell', code(`print('rm @R@/.claude/set*')`, API, 'python3 - | sh ').replace(`| sh <<'E'`, `<<'E' | sh`)],
    ['a body read by a shell', `bash <<'E'\nrm @R@/.claude/set*\nE\n${API}`],
    ['a body read by xargs', `xargs rm <<'E'\n@R@/.claude/set*\nE\n${API}`],
    ['an unquoted tag', `cat > /tmp/w/n.txt <<E\n$(rm @R@/.claude/set*)\nE\n${API}`],
    ['cat made something else', `cat() { sh; }\ncat > /tmp/w/n.txt <<'E'\nrm @R@/.claude/set*\nE\n${API}`],
  ])('%s', (_n, c) => expect(both(c)).toEqual(DENY))
})

it('only the signs in the body change, and names in it stay', () => {
  const c = code(`open('/a/.claude/settings*.json')\nx = (1). real`, API)
  expect(withoutHeredocSigns(c, root)).toBe(code(`open('/a/.claude/settings_.json')\nx = (1)_ real`, API))
  expect(withoutHeredocSigns(code('print(1)', API), root)).toBeNull()
  expect(withoutHeredocSigns(API, root)).toBeNull()
})

describe('python code beside the API helper: the path it writes is written out', () => {
  const run = (body: string) => withoutHeredocSigns(`python3 - <<'E'\n${body}\nprint('a * b')\nE\nbash scripts/marveen-api.sh message a b /tmp/n.txt`, root)
  it.each([
    ['a literal path', `open('/tmp/n.txt', 'w').write('x')`],
    ['a name set once to a literal', `p = '/tmp/n.txt'\nopen(p, 'w').write('x')`],
    ['read, changed, written', `p = '/tmp/n.txt'\ns = open(p).read()\nopen(p, 'w').write(s)`],
    ['a built path that is only read', `p = '/tmp/' + 'n.txt'\nprint(open(p).read())`],
  ])('%s: looked at again', (_n, body) => expect(run(body)).not.toBeNull())
  it.each([
    ['joined', `p = 'scripts/marveen-' + 'api.sh'\nopen(p, 'w').write('x')`],
    ['joined in the call', `open('scripts/marveen-' + 'api.sh', 'w').write('x')`],
    ['two literals side by side', `open('scripts/marveen-' 'api.sh', 'w').write('x')`],
    ['an escape', `open('scripts/marveen\\x2dapi.sh', 'w').write('x')`],
    ['an f-string', `a = 'api'\nopen(f'scripts/marveen-{a}.sh', 'w').write('x')`],
    ['set twice', `p = '/tmp/n.txt'\np = 'scripts/marveen-' + 'api.sh'\nopen(p, 'w').write('x')`],
    ['added to', `p = 'scripts/marveen-'\np += 'api.sh'\nopen(p, 'w').write('x')`],
    ['a loop variable', `for p in ['scripts/marveen-' + 'api.sh']:\n    open(p, 'w').write('x')`],
    ['a loop over a name set before', `p = '/tmp/n.txt'\nfor p in ['scripts/marveen-' + 'api.sh']:\n    open(p, 'w').write('x')`],
    ['open under another name', `o = open\no('scripts/marveen-' + 'api.sh', 'w').write('x')`],
    ['a dict value', `d = {'p': 'scripts/marveen-' + 'api.sh'}\nopen(d['p'], 'w').write('x')`],
  ])('%s: no second look', (_n, body) => expect(run(body)).toBeNull())
  it('the helper by its whole name stays denied too', () => {
    expect(run(`open('scripts/marveen-api.sh', 'w').write('x')`)).toBeNull()
  })
})

// The database rules read `[name]` and `/* */`, two of the signs the second look takes out. The original text is what runs.
describe('python code that opens a database gets no second look', () => {
  const DB = '@R@/store/claudeclaw.db'
  const body = (sql: string) => `import sqlite3\nc = sqlite3.connect('${DB}')\nc.execute("""${sql}""")\nc.commit()\nprint('a * b')`
  const NAMES = ['approvals', '[approvals]', '"approvals"', '`approvals`', 'main.approvals', 'main.[approvals]', '[main].[approvals]', '/**/approvals', '/* x */ approvals', '/**/[approvals]']
  const closed = (c: string) => {
    expect(both(c)).toEqual(DENY)
    expect(withoutHeredocSigns(c.replaceAll('@R@', root), root)).toBeNull()
  }
  it.each([
    ...NAMES.flatMap((n) => [`UPDATE ${n} SET status = 1`, `DELETE FROM ${n}`, `INSERT INTO ${n} VALUES (1)`]),
    'INSERT OR REPLACE INTO [approvals] VALUES (1)',
    'UPDATE/**/approvals SET status = 1',
    'UPDATE/**/[approvals]SET status = 1',
    'DELETE/**/FROM/**/approvals',
    'DROP TABLE [approvals]',
    'ALTER TABLE [approvals] RENAME TO x',
    'WITH x AS (SELECT * FROM t) UPDATE [approvals] SET status = 1',
    'CREATE TRIGGER t AFTER INSERT ON memories BEGIN UPDATE [approvals] SET status = 1; END',
  ])('%s', (sql) => closed(code(body(sql), API)))

  const SQL = 'UPDATE [approvals] SET status = 1'
  it.each([
    ['an alias of the module', body(SQL).replace('import sqlite3', 'import sqlite3 as s').replace('sqlite3.connect', 's.connect')],
    ['only the function', body(SQL).replace('import sqlite3', 'from sqlite3 import connect as k').replace('sqlite3.connect', 'k')],
    ['the module in other letters', body(SQL).replace('import sqlite3', 'import \uff53qlite3 as s').replace('sqlite3.connect', 's.connect')],
    ['the module in a list', body(SQL).replace('import sqlite3', 'import json, sqlite3')],
    ['a path put together', body(SQL).replace(`'${DB}'`, `'@R@/store/' + 'claude' + 'claw.db'`)],
    ['a relative path', body(SQL).replace(DB, 'store/claudeclaw.db')],
    ['another database, attached', body(`ATTACH '${DB}' AS m`).replace(`'${DB}')`, `'/tmp/w/x.db')`) + `\nc.execute('DELETE FROM m.[approvals]')`],
    ['the statement in a name', body(SQL).replace(`c.execute("""${SQL}""")`, `q = "${SQL}"\nc.execute(q)`)],
  ])('%s', (_n, b) => closed(code(b, API)))

  it('the helper first, or a second body beside it', () => {
    closed(`${API}\n${code(body(SQL), 'date +%T')}`)
    closed(`${text('date +%T')}\n${code(body(SQL), API)}`)
  })
  it('another database module is no data code at all', () => {
    for (const m of ['apsw', 'dbm', 'shelve', '_sqlite3']) expect(withoutHeredocSigns(code(`import ${m}\nprint('a * b')`, API), root)).toBeNull()
  })
})

// GATEFALSEDENY1224: the path of a `file:` address ends at its `?`, so the signs inside an address stay as they are
describe('a file: address in a body is found as the path it names', () => {
  const mention = (address: string) => code(`t = "count(*) ${address}"\nopen('/tmp/w/note.txt', 'w').write(t)`, API)
  it.each([
    'file:@R@/.claude/settings.json', 'file:@R@/.claude/settings.json?mode=rw', 'FILE:@R@/.claude/settings.json?mode=rw',
    'file://localhost@R@/.claude/settings.json?a=1', 'file:@R@/.claude/settings.json?a=*', 'file:@R@/.claude/settings.json?a=[1]',
  ])('%s', (address) => expect(both(mention(address))).toEqual(DENY))
  it('an address that names no protected file changes nothing', () => {
    expect(both(mention('file:/tmp/w/x.db?mode=ro'))).toEqual(ALLOW)
    expect(both(mention('see the file: is it * or ?'))).toEqual(ALLOW)
  })
})
