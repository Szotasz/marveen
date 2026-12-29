// The rules that reached develop while the second look (GATEHEREDOCTEXT1226, GATEREADSUBST1226) was in review, judged through
// it: the web logins are a protected table (WEBLOGINTABLE1227), and the main agent may remove a backup copy of the database
// (DBCOPYRM1228). The second look may open neither. The decision function only reads: nothing runs here.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agent: string
let copy: string
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'second-look-')))
  root = join(base, 'Install')
  agent = join(root, 'agents', 'samu')
  copy = join(base, 'Install-backups', 'old')
  for (const d of [join(agent, '.claude-config'), join(root, 'store'), copy]) mkdirSync(d, { recursive: true })
  for (const d of [join(root, 'store'), copy]) for (const x of ['', '-wal']) writeFileSync(join(d, `claudeclaw.db${x}`), 'x')
})
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

// the main agent, then a sub-agent
const both = (command: string) => {
  const c = command.replaceAll('@R@', root).replaceAll('@DB@', join(root, 'store', 'claudeclaw.db')).replaceAll('@COPY@', copy)
  return [
    gateDecision('Bash', { command: c }, { cwd: root, root, subAgent: false, projectDir: root, configDir: null }).deny,
    gateDecision('Bash', { command: c }, { cwd: root, root, subAgent: true, projectDir: agent, configDir: join(agent, '.claude-config') }).deny,
  ]
}
const ALLOW = [false, false]
const DENY = [true, true]
const API = 'bash scripts/marveen-api.sh message-close 12 --no-notify'
const Q = `sqlite3 -readonly @DB@ "SELECT id FROM kanban_cards WHERE id LIKE '43da%'"`
const body = (head: string, text: string, tail: string) => `${head} <<'E'\n${text}\nE\n${tail}`
const NOTE = 'one * two (x).'

it('the shapes below pass when they touch neither', () => {
  expect(both(`n=$(${Q}); echo "$n"`)).toEqual(ALLOW)
  expect(both(body('cat > /tmp/w/n.txt', NOTE, API))).toEqual(ALLOW)
})

describe('a write on vault_web_logins stays denied', () => {
  const NAMES = ['vault_web_logins', '[vault_web_logins]', 'main.[vault_web_logins]', '/**/vault_web_logins', 'VAULT_WEB_LOGINS']
  describe.each(NAMES.flatMap((n) => [`UPDATE ${n} SET allowed_agents = 'x'`, `DELETE FROM ${n}`]))('%s', (sql) => {
    it.each([
      ['a quoted heredoc into sqlite3', body('sqlite3 @DB@', `${sql};\nSELECT count(*) FROM t;`, API)],
      ['a file from a quoted heredoc, fed to sqlite3', body('cat > /tmp/w/n.txt', `${sql};\n-- ${NOTE}`, `sqlite3 @DB@ < /tmp/w/n.txt; ${API}`)],
      ['python in a quoted heredoc', body('python3 -', `import sqlite3\nc = sqlite3.connect('@DB@')\nc.execute("""${sql}""")\nprint('${NOTE}')`, API)],
      ['beside a note in a quoted heredoc', body('cat > /tmp/w/n.txt', NOTE, `sqlite3 @DB@ "${sql}"; ${API}`)],
      ['in a substitution', `x=$(sqlite3 @DB@ "${sql}"); echo "$x"`],
      ['in a substitution, -readonly', `x=$(sqlite3 -readonly @DB@ "${sql}"); echo "$x"`],
      ['printed into sqlite3 in a substitution', `x=$(echo "${sql}" | sqlite3 -readonly @DB@ "SELECT 1"); echo "$x"`],
      ['in a variable, beside a substitution', `q="${sql}"; n=$(${Q}); echo "$n"; sqlite3 @DB@ "$q"`],
      ['as the output of a substitution', `q=$(echo "${sql}" | grep "a"); sqlite3 @DB@ "$q"`],
      ['beside a substitution', `n=$(${Q}); echo "$n"; sqlite3 @DB@ "${sql}"`],
    ])('%s', (_n, c) => expect(both(c)).toEqual(DENY))
  })
})

// The exception is for the tool's whole command as it was given. The second look judges a rewritten one, and never a part alone.
describe('the exception for a backup copy does not grow through the second look', () => {
  const RM = 'rm @COPY@/claudeclaw.db'
  it('the plain command passes for the main agent only', () => expect(both(RM)).toEqual([false, true]))
  it.each([
    ['beside a reading substitution', `n=$(${Q}); echo "$n"; ${RM}`],
    ['before a reading substitution', `${RM}; echo "$(${Q})"`],
    ['the path from a substitution', `rm "$(find @COPY@ -name claudeclaw.db)"`],
    ['the path through a variable', `f=$(find @COPY@ -name claudeclaw.db); rm "$f"`],
    ['the folder from a substitution', `d=$(echo "@COPY@"); rm $d/claudeclaw.db`],
    ['inside a substitution', `x=$(${RM}); echo "$x"; echo "$(${Q})"`],
    ['after a note in a quoted heredoc', body('cat > /tmp/w/n.txt', NOTE, RM)],
    ['the same, with the API helper', body('cat > /tmp/w/n.txt', NOTE, `${RM}; ${API}`)],
    ['a script from a quoted heredoc', body('cat > /tmp/w/n.sh', `${RM}\n# ${NOTE}`, 'bash /tmp/w/n.sh')],
    ['the live file beside a substitution', `n=$(${Q}); echo "$n"; rm @DB@-wal`],
    ['the live file after a note', body('cat > /tmp/w/n.txt', NOTE, `rm @DB@; ${API}`)],
    ['the folder swapped for the store', `n=$(${Q}); echo "$n"; mv @COPY@ @COPY@.bak; ln -s @R@/store @COPY@; ${RM}`],
  ])('%s', (_n, c) => expect(both(c)).toEqual(DENY))
})
