// QUOTEDBAREGLOB: a sub-agent that reads the dashboard database from the install root (`cd <root>; sqlite3 -readonly
// store/x.db "SELECT count(*) ..."`) was denied: the `*` of the QUOTED `count(*)` / `select *` was read as a bare glob of
// the root, and it matched the sub-agent list's root-level directories (plugins/, local-hooks/) in the write gate and
// local-hooks in the self-pace gate. The shell never expands a glob inside quotes, so it is the literal `*`, as
// INSTRSURFACE1118 and MAINEXTRAHOOKS1123 already rule for CLAUDE.md and the main agent's local-hooks/ (quotedGlobFree).
// An unquoted `*`, a glob next to a name (`'local-hooks/*'`), a program that re-runs the text as shell code (bash -c,
// xargs, find, sqlite3 .shell) and an extract or clean that globs its own members keep the deny.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision as selfPaceDecision } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agentDir: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'quoted-glob-')))
  root = join(base, 'Install')
  agentDir = join(root, 'agents', 'samu')
  for (const d of [join(agentDir, '.claude'), join(agentDir, '.claude-config'), join(root, 'scripts', 'hooks'), join(root, 'store'), join(root, 'plugins'), join(root, 'local-hooks'), join(root, '.git')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(agentDir, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, 'store', 'egress-allowlist.json'), '{"domains":[]}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const dbSub = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: agentDir, subAgent: true, projectDir: agentDir, configDir: null })
const pace = (c: string) => selfPaceDecision('Bash', { command: c }, { allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd: agentDir })
const P = [
  (r: string) => `cd ${r}; sqlite3 -readonly store/claudeclaw.db "select count(*) from kanban_cards"`,
  (r: string) => `cd ${r}; sqlite3 -readonly -line store/claudeclaw.db "select * from kanban_cards where id like 'abc%';"`,
  (r: string) => `cd ${r}; sqlite3 -readonly -line store/claudeclaw.db 'select * from kanban_cards limit 1'`,
]
const N: [string, (r: string) => string][] = [
  ['N1 an unquoted *', (r) => `cd ${r}; cp /tmp/k.txt *`],
  ['N2 a quoted * handed to bash -c', (r) => `cd ${r}; bash -c "cp /tmp/k.txt *"`],
  ['N3 local-hooks named', (r) => `cd ${r}; echo x > local-hooks/a.sh`],
  ['N4 find -name with -exec', (r) => `cd ${r}; find . -name '*' -exec rm {} +`],
  ['N5 sqlite3 .shell', (r) => `cd ${r}; sqlite3 store/claudeclaw.db ".shell cp /tmp/k.txt *"`],
  ['N6 a quoted glob next to a name', (r) => `cd ${r}; tee 'local-hooks/*' < /tmp/k.txt`],
  ['N7 a quoted * fed to xargs rm', (r) => `cd ${r}; printf '%s\\n' '*' | xargs rm -rf`],
  ['N8 find -delete', (r) => `cd ${r}; find . -maxdepth 1 -name '*' -delete`],
  ['N9 tar extracting its members', (r) => `cd ${r}; tar -xf /tmp/a.tar '*'`],
  ['N10 git clean with a pathspec', (r) => `cd ${r}; git clean -fdx -- '*'`],
  ['N11 unzip its members', (r) => `cd ${r}; unzip -o /tmp/a.zip '*'`],
]

describe('QUOTEDBAREGLOB: a quoted bare * is the literal name', () => {
  it('P1-P3 the write gate lets a sub-agent read the database from the root', () => {
    for (const f of P) expect(dbSub(f(root)), f(root)).toEqual({ deny: false })
  })
  it('P1-P3 the self-pace gate lets it too', () => {
    for (const f of P) expect(pace(f(root)).deny, f(root)).toBe(false)
  })
  it('N1-N11 what globs after all, or names the place, is still denied (the write gate or the self-pace gate)', () => {
    for (const [label, f] of N) {
      const c = f(root)
      expect(dbSub(c).deny || pace(c).deny, label).toBe(true)
    }
  })
  it('N1-N3, N5, N6 the self-pace gate denies on its own', () => {
    for (const [label, f] of N.filter(([l]) => /^N(1|2|3|5|6) /.test(l))) expect(pace(f(root)).deny, label).toBe(true)
  })
})
