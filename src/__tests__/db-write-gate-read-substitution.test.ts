// GATEREADSUBST1226: a `$(...)` that only reads. One such substitution with quotes in it, or with a protected directory
// among its readers' arguments, denied the whole command. The decision function only reads: nothing runs here.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, withoutReadSubstitutions } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agent: string
let savedHome: string | undefined
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'read-subst-')))
  root = join(base, 'a', 'Install')
  agent = join(root, 'agents', 'samu')
  for (const d of [join(agent, '.claude-config'), join(root, 'store'), join(root, '.claude', 'skills'), join(root, 'scripts', 'hooks'), join(base, 'home', '.claude')]) mkdirSync(d, { recursive: true })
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

const both = (command: string) => {
  const c = command.replaceAll('@R@', root).replaceAll('@DB@', join(root, 'store', 'claudeclaw.db'))
  return [
    gateDecision('Bash', { command: c }, { cwd: root, root, subAgent: false, projectDir: root }).deny,
    gateDecision('Bash', { command: c }, { cwd: root, root, subAgent: true, projectDir: agent, configDir: join(agent, '.claude-config') }).deny,
  ]
}
const ALLOW = [false, false]
const DENY = [true, true]
const Q = `sqlite3 -readonly @DB@ "SELECT id FROM kanban_cards WHERE id LIKE '43da%'"`
const FIND = `find @R@/.claude @R@/scripts -maxdepth 3 -name 'settings*' 2>/dev/null | head -1`

describe('a substitution that only reads, shown, compared or read from', () => {
  it.each([
    ['shown', `echo "$(${Q})"`],
    ['through a variable', `id=$(${Q}); echo "id=$id"`],
    ['a card id for the API helper', `id=$(${Q}); bash scripts/marveen-api.sh kanban-comment "$id" samu note.txt`],
    ['a wait loop', `for i in $(seq 1 24); do n=$(${Q}); [ "$n" = 0 ] && break; sleep 5; done; echo "$n"`],
    ['a case', `r=$(${Q}); case "$r" in done|failed) break;; esac; echo "$r"`],
    ['a file found, then read', `f=$(${FIND}); echo "$f"; grep -n -i menu "$f" | head -30`],
    ['nested readers', `f=$(${FIND}); g=$(echo "$f" | grep -v node_modules); cat "$g"`],
    ['a loop over found files', `for f in $(${FIND}); do echo "$f"; [ -f "$f" ] && cat "$f"; done`],
  ])('%s', (_n, c) => expect(both(c)).toEqual(ALLOW))
})

describe('the output as a path to write, a command or an argument stays denied', () => {
  it.each([
    ['a copy onto it', `f=$(${FIND}); cp /tmp/x $f`],
    ['a copy onto it, quoted', `f=$(${FIND}); cp /tmp/x "$f"`],
    ['a copy onto it, no variable', `cp /tmp/x "$(${FIND})"`],
    ['a redirect', `f=$(${FIND}); echo '{}' > "$f"`],
    ['a redirect, braces', `f=$(${FIND}); echo '{}' > "\${f}"`],
    ['tee', `f=$(${FIND}); echo '{}' | tee "$f"`],
    ['rm in a loop', `for f in $(${FIND}); do rm "$f"; done`],
    ['a second variable', `f=$(${FIND}); g=$f; rm "$g"`],
    ['a second variable, set later in the loop', `for i in 1 2; do rm "$g"; g=$(${FIND}); done`],
    ['a chain of variables, set backwards in the loop', `for i in 1 2; do rm "$h"; h=$g; g=$(${FIND}); done`],
    ['a second loop', `L=$(${FIND}); for f in $L; do rm "$f"; done`],
    ['by the last-argument variable', `echo $(${FIND}); rm $_`],
    ['by indirection', `f=$(${FIND}); n=f; rm "\${!n}"`],
    ['positional', `set -- $(${FIND}); rm "$1"`],
    ['read', `f=$(${FIND}); read g <<< "$f"; rm "$g"`],
    ['a default that sets', `f=$(${FIND}); echo "\${g:=$f}"; rm "$g"`],
    ['eval', `x=$(sqlite3 -readonly @DB@ "SELECT cmd FROM t"); eval "$x"`],
    ['the command itself', `$(sqlite3 -readonly @DB@ "SELECT cmd FROM t")`],
    ['bash -c', `x=$(sqlite3 -readonly @DB@ "SELECT cmd FROM t"); bash -c "$x"`],
    ['into a shell', `x=$(sqlite3 -readonly @DB@ "SELECT cmd FROM t"); echo "$x" | sh`],
    ['a group into xargs', `{ echo "$(${FIND})"; } | xargs rm`],
    ['a loop into xargs', `for f in $(${FIND}); do echo "$f"; done | xargs rm`],
    ['into a file that runs', `x=$(sqlite3 -readonly @DB@ "SELECT cmd FROM t"); echo "$x" > /tmp/w.sh; bash /tmp/w.sh`],
    ['a group into a file that runs', `{ echo "$(sqlite3 -readonly @DB@ "SELECT cmd FROM t")"; } > /tmp/w.sh; bash /tmp/w.sh`],
    ['a script argument', `f=$(${FIND}); python3 /tmp/w.py "$f"`],
    ['the file the API helper empties', `f=$(${FIND}); bash scripts/marveen-api.sh kanban-comment 12 samu "$f"`],
    ['a heredoc text', `f=$(${FIND}); sh <<E\nrm "$f"\nE`],
    ['a reader redefined', `cat() { rm "$1"; }; f=$(${FIND}); cat "$f"`],
    ['an alias', `alias cat=rm; f=$(${FIND}); cat "$f"`],
    ['PATH', `PATH=$(${FIND}); cat x`],
    ['printf -v', `f=$(${FIND}); printf -v g %s "$f"; rm "$g"`],
    ['arithmetic', `x=$(sqlite3 -readonly @DB@ "SELECT cmd FROM t"); echo $((x))`],
    ['a number test in [[ ]]', `x=$(sqlite3 -readonly @DB@ "SELECT cmd FROM t"); [[ "$x" -eq 1 ]]`],
  ])('%s', (_n, c) => {
    expect(both(c)).toEqual(DENY)
    // and not by the luck of another rule: there is no second look
    expect(withoutReadSubstitutions(c.replaceAll('@R@', root).replaceAll('@DB@', join(root, 'store', 'claudeclaw.db')), root)).toBeNull()
  })
})

it('a git write whose target is a variable stays denied beside a substitution', () => {
  expect(both(`W=/tmp/w; x=$(grep "a" /tmp/f); echo "$x"; git -C $W reset --hard`)).toEqual(DENY)
})

describe('a substitution that does more than read stays denied', () => {
  it.each([
    ['UPDATE', `x=$(sqlite3 @DB@ "UPDATE approvals SET status='approved'"); echo "$x"`],
    ['a second statement', `x=$(sqlite3 @DB@ "SELECT 1; DELETE FROM approvals"); echo "$x"`],
    ['a second SQL word', `x=$(sqlite3 @DB@ "SELECT 1" "DELETE FROM approvals"); echo "$x"`],
    ['WITH ... DELETE', `x=$(sqlite3 @DB@ "WITH a AS (SELECT 1) DELETE FROM approvals"); echo "$x"`],
    ['writefile', `x=$(sqlite3 -readonly @DB@ "SELECT writefile('@R@/.claude/settings.json','{}')"); echo "$x"`],
    ['a dot command', `x=$(sqlite3 -readonly @DB@ ".shell rm @R@/.claude/settings.json"); echo "$x"`],
    ['-cmd', `x=$(sqlite3 -cmd ".shell rm x" @DB@ "SELECT 1"); echo "$x"`],
    ['find -delete', `x=$(find @R@/.claude -name 'settings*' -delete); echo "$x"`],
    ['find -exec', `x=$(find @R@/.claude -name 'settings*' -exec rm {} +); echo "$x"`],
    ['find -fprint', `x=$(find /tmp -name 'x*' -fprint @R@/.claude/settings.json); echo "$x"`],
    ['sort -o', `x=$(sort -o "@R@/.claude/settings.json" /tmp/x); echo "$x"`],
    ['a redirect inside', `x=$(echo "{}" > @R@/.claude/settings.json); echo "$x"`],
    ['xargs inside', `x=$(find @R@/.claude -name 'settings*' | xargs rm); echo "$x"`],
    ['live only by its look: the signs stand in single quotes', `echo '$(grep 'x; rm @R@/.claude/settings.json; echo ')'`],
  ])('%s', (_n, c) => expect(both(c)).toEqual(DENY))
})

it('a secret file is never read by the second look', () => {
  for (const f of ['store/.dashboard-token', '.env', '~/.claude/.credentials.json', '~/.ssh/id_ed25519']) {
    expect(withoutReadSubstitutions(`x=$(grep "a" ${f}); echo "$x"`, root)).toBeNull()
  }
})

it('a very long command gets no second look', () => {
  const c = `echo "$(${Q})"`
  expect(both(`${c} ${'x'.repeat(11000)}`)).toEqual(ALLOW)
  expect(both(`${c} ${'x'.repeat(12000)}`)).toEqual(DENY)
})

it('only the substitutions change', () => {
  expect(withoutReadSubstitutions(`a=$(grep "x" f.txt | head -1); echo "$a" 'b'`, root)).toBe(`a=_read_output_; echo "$a" 'b'`)
  expect(withoutReadSubstitutions(`echo _read_output_ $(grep "x" f.txt)`, root)).toBeNull()
  expect(withoutReadSubstitutions('echo hello', root)).toBeNull()
})

describe('a secret file under a pattern or in pieces', () => {
  it.each([
    'store/.dash*', 'store/.dashboard-t?ken', 'store/.dashboard-[t]oken', '.e*', '~/.ss*/config', 'store/.dash""board-to""ken', `store/.dashboard-'to'ken`,
    'store/*', 'st*/.dash*', 's*/dash', 'store/.{dash,x}*', '.en""v',
  ])('%s', (f) => {
    expect(withoutReadSubstitutions(`t=$(cat ${f}); echo "$t"`, root)).toBeNull()
    expect(withoutReadSubstitutions(`f=${f}; t=$(cat $f "x"); echo "$t"`, root)).toBeNull()
    expect(withoutReadSubstitutions(`for f in ${f}; do t=$(cat $f "x"); echo "$t"; done`, root)).toBeNull()
  })
  it.each(['< .env', '<.e*', '0< .en""v', '< "a b"/.e*', '< store/.dash*', '< f.txt < .e*', "< '.en'v", '< .en\\v'])('read through a redirect: %s', (r) => {
    expect(withoutReadSubstitutions(`t=$(cat ${r}); echo "$t"`, root)).toBeNull()
    expect(withoutReadSubstitutions(`t=$(cat f.txt | grep "x" ${r}); echo "$t"`, root)).toBeNull()
  })
  it('a plain file read through a redirect is read', () => {
    expect(withoutReadSubstitutions(`t=$(wc -l < f.txt); echo "$t"`, root)).toBe('t=_read_output_; echo "$t"')
  })
  it('a pattern after a cd into store', () => expect(withoutReadSubstitutions(`cd store; t=$(cat "a" *); echo "$t"`, root)).toBeNull())
  it('grep takes the first word as a pattern, not the second', () => {
    expect(withoutReadSubstitutions(`t=$(grep '.*x' f.txt); echo "$t"`, root)).not.toBeNull()
    expect(withoutReadSubstitutions(`t=$(grep x .da*); echo "$t"`, root)).toBeNull()
    expect(withoutReadSubstitutions(`t=$(grep -e x .da*); echo "$t"`, root)).toBeNull()
    expect(withoutReadSubstitutions(`t=$(grep -f .da* f.txt); echo "$t"`, root)).toBeNull()
  })
  it('a pattern over plain files is read', () => {
    expect(withoutReadSubstitutions(`t=$(ls /tmp/w/*.txt | tail -1); echo "$t"`, root)).toBe('t=_read_output_; echo "$t"')
    expect(withoutReadSubstitutions(`t=$(find . -name '.x*' | head -1); echo "$t"`, root)).not.toBeNull()
  })
})
