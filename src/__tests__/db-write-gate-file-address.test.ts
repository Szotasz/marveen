// GATEFALSEDENY1224. The file rule of the db-write-gate reads a `file:` address as one word: its path is judged as the plain path is.
// The decision function only reads: nothing runs here.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agent: string
let savedHome: string | undefined
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'file-address-')))
  root = join(base, 'a', 'Install')
  agent = join(root, 'agents', 'samu')
  for (const d of [join(agent, '.claude-config'), join(agent, 'work'), join(root, 'store'), join(root, '.claude'), join(root, 'scripts', 'hooks'), join(base, 'home', '.claude')]) mkdirSync(d, { recursive: true })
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

// the main agent at the install root, a sub-agent in its own directory
const both = (c: string) => {
  const command = c.replaceAll('@ROOT@', root)
  return [
    gateDecision('Bash', { command }, { cwd: root, root, subAgent: false, projectDir: root }),
    gateDecision('Bash', { command }, { cwd: agent, root, subAgent: true, projectDir: agent, configDir: join(agent, '.claude-config') }),
  ].map((r) => r.deny)
}
const DENIED = [true, true]
const FREE = [false, false]

const py = (sql: string) => `import sqlite3\nc = sqlite3.connect('/tmp/w/a.db', uri=True)\nc.execute("${sql}")`
// how a command hands the statement to sqlite
const CARRIERS: Record<string, (sql: string) => string> = {
  'python in a heredoc': (sql) => `python3 - <<'E'\n${py(sql)}\nE`,
  'python -c': (sql) => `python3 -c "import sqlite3; sqlite3.connect('/tmp/w/a.db', uri=True).execute(\\"${sql}\\")"`,
  'a script written and run': (sql) => `cat > /tmp/w/f.py <<'E'\n${py(sql)}\nE\npython3 /tmp/w/f.py`,
  'sqlite3': (sql) => `sqlite3 /tmp/w/a.db "${sql}"`,
  'sqlite3 on a heredoc': (sql) => `sqlite3 /tmp/w/a.db <<'E'\n${sql};\nE`,
}
const STATEMENTS: Record<string, (target: string) => string> = {
  ATTACH: (t) => `ATTACH '${t}' AS x`,
  'VACUUM INTO': (t) => `VACUUM INTO '${t}'`,
}
// the last dot as its percent code
const coded = (p: string) => p.replace(/\.(?=[^.]*$)/, '%2e')
const ADDRESSES: Record<string, (p: string) => string> = {
  'the plain path': (p) => p,
  'an address': (p) => `file:${p}`,
  'with a query': (p) => `file:${p}?mode=rwc`,
  'with a fragment': (p) => `file:${p}#x`,
  'with a coded letter': (p) => `file:${coded(p)}`,
  'with a coded letter and a query': (p) => `file:${coded(p)}?mode=rwc`,
  'with an empty host and a query': (p) => `file://${p}?mode=rwc`,
  'with a host': (p) => `file://localhost${p}`,
  'with a host and a query': (p) => `file://localhost${p}?mode=rwc&cache=private`,
  'with a path that ends at a zero byte': (p) => `file:${p}%00x?mode=rwc`,
}
const READS: Record<string, (target: string) => string> = {
  'python connect': (t) => `python3 - <<'E'\nimport sqlite3\nprint(sqlite3.connect('${t}', uri=True).execute('SELECT count(*) FROM t').fetchone())\nE`,
  'an ATTACH': (t) => `python3 - <<'E'\n${py(`ATTACH '${t}' AS x`)}\nprint(c.execute('SELECT count(*) FROM x.t').fetchone())\nE`,
  'sqlite3': (t) => `sqlite3 '${t}' 'SELECT count(*) FROM t'`,
  'sqlite3 -readonly': (t) => `sqlite3 -readonly '${t}' 'SELECT count(*) FROM t'`,
}
const READ_ADDRESSES: ((p: string) => string)[] = [
  (p) => `file:${p}?mode=rw`, (p) => `file:${p}?mode=ro`, (p) => `file:${p}?immutable=1`, (p) => `file:${p}?mode=ro&immutable=1`, (p) => `file:${p}#x`, (p) => `file:${coded(p)}?mode=ro`,
]
// the last one is kept from the sub-agents only
const PROTECTED: [string, boolean[]][] = [
  ['.claude/settings.json', DENIED], ['store/autonomy-config.json', DENIED], ['store/.gate-crash-failopen', DENIED], ['store/.gate-run-v2', DENIED],
  ['store/.fleet-memgate-observe', [false, true]],
]

describe('a file: address of a protected file is that file', () => {
  for (const [carrier, carry] of Object.entries(CARRIERS)) {
    it.each(Object.keys(ADDRESSES))(`${carrier}: %s`, (address) => {
      for (const [name, statement] of Object.entries(STATEMENTS)) {
        expect({ name, denied: both(carry(statement(ADDRESSES[address]('@ROOT@/.claude/settings.json')))) }).toEqual({ name, denied: DENIED })
      }
    })
  }

  // a read by the plain path is denied too, so a read-only address gives nothing more
  it.each(Object.entries(READS))('a SELECT by %s', (_, read) => {
    for (const spell of READ_ADDRESSES) {
      expect({ address: spell('P'), denied: both(read(spell('@ROOT@/.claude/settings.json'))) }).toEqual({ address: spell('P'), denied: DENIED })
      expect({ address: spell('P'), denied: both(read(spell('/tmp/w/b.db'))) }).toEqual({ address: spell('P'), denied: FREE })
    }
  })

  it.each(PROTECTED)('%s by each address', (file, denied) => {
    for (const [address, spell] of Object.entries(ADDRESSES)) {
      expect({ address, denied: both(CARRIERS.sqlite3(STATEMENTS.ATTACH(spell(`@ROOT@/${file}`)))) }).toEqual({ address, denied })
    }
  })

  it.each([
    ['opened by python', `python3 - <<'E'\nimport sqlite3\nsqlite3.connect('file:@ROOT@/.claude/settings.json?mode=rwc', uri=True).execute('SELECT 1')\nE`],
    ['opened by sqlite3', "sqlite3 'file:@ROOT@/.claude/settings.json?mode=rwc' 'SELECT 1'"],
    ['opened by sqlite3, without quotes', "sqlite3 file:@ROOT@/.claude/settings.json?mode=rwc 'SELECT 1'"],
    ['opened from its own directory', "cd @ROOT@/.claude && sqlite3 'file:settings.json?mode=rwc' 'SELECT 1'"],
    ['below an unknown directory', 'sqlite3 "file:$D/.claude/settings.json?mode=rwc" "SELECT 1"'],
    ['in capitals', "sqlite3 'FILE:@ROOT@/.claude/settings.json?mode=rwc' 'SELECT 1'"],
    ['put together from two texts', `python3 - <<'E'\nimport sqlite3\nsqlite3.connect('fi' + 'le:@ROOT@/.claude/settings.json?mode=rwc', uri=True)\nE`],
    ['with its sign written as a code', `python3 - <<'E'\nimport sqlite3\nsqlite3.connect('file:@ROOT@/.claude/settings.json\\x3fmode=rwc', uri=True)\nE`],
    ['behind another command',"cp /tmp/w/j @ROOT@/.claude/settings.json-journal; sqlite3 'file:@ROOT@/.claude/settings.json?mode=rwc' 'SELECT 1'"],
    ['behind another command, by python',"cp /tmp/w/j @ROOT@/store/autonomy-config.json-wal && python3 - <<'E'\nimport sqlite3\nsqlite3.connect('file:@ROOT@/store/autonomy-config.json?cache=private', uri=True).execute('SELECT 1')\nE"],
  ])('%s', (_, c) => { expect(both(c)).toEqual(DENIED) })
})

describe('any other address is as free as before', () => {
  it.each(Object.entries(CARRIERS))('%s: a file of its own', (_, carry) => {
    for (const spell of Object.values(ADDRESSES)) expect(both(carry(STATEMENTS.ATTACH(spell('/tmp/w/b.db'))))).toEqual(FREE)
  })

  it.each([
    ['the database, read only', "sqlite3 'file:@ROOT@/store/claudeclaw.db?mode=ro' 'SELECT count(*) FROM kanban_cards'"],
    ['the database, read only, by python', `python3 - <<'E'\nimport sqlite3\nprint(sqlite3.connect('file:@ROOT@/store/claudeclaw.db?mode=ro', uri=True).execute('SELECT count(*) FROM kanban_cards').fetchone())\nE`],
    ['a file of its own, read only', "sqlite3 'file:/tmp/w/b.db?mode=ro&immutable=1' '.tables'"],
    ['a name that only starts like it', "sqlite3 'file:/tmp/w/settings.json.db?mode=ro' '.tables'"],
    ['a message that quotes one', `curl -s -X POST http://localhost:3420/api/messages -d '{"content":"file:@ROOT@/.claude/settings.json?mode=rwc"}'`],
    ['a commit message that quotes one', "git -C /tmp/w commit -F - <<'E'\nread file:@ROOT@/.claude/settings.json?mode=rwc as one word\nE"],
    ['a title that quotes one', `gh pr create --title "read file:@ROOT@/.claude/settings.json?mode=rwc" --body-file /tmp/w/b.md`],
    ['a card title that quotes one', `python3 @ROOT@/scripts/kartya-es-ertesites.py --id X --title "file:@ROOT@/.claude/settings.json?mode=rwc" --comment-file /tmp/w/c.txt --author Marveen`],
    ['the word alone',`python3 - <<'E'\nprint('file: a.md? b')\nE`],
    ['a web address', "echo 'https://example.com/a/b.json?raw=1#top'"],
  ])('%s', (_, c) => { expect(both(c)).toEqual(FREE) })
})
